import { requestForAction } from "../lib/liveAgent";
import callChecks from "../lib/callChecks.json";
import { useEffect, useRef, useCallback } from "react";
import { useElementSize, NARROW_CARD_PX } from "./useElementSize";
import { HelpCircle, Sparkles, Check, Clock, X } from "lucide-react";
import { onQuestionDetected, onTranscriptFinal, onTranscriptUpdate } from "../lib/events";
import { liveGrant, beginLiveRequest, LiveRequestError, meetingGuard, type LiveRequest } from "../lib/liveRequest";
import {
  isRefused, answerRunning, autoAnswerRunning, decideTurnStep, inTurn, logAutoAnswer, submitManual, sameQuestion, questionRevision,
  dispatchLiveRequest, stopAutoAnswer,
} from "../lib/autoAnswer";
import { useStreamStore } from "../stores/streamStore";
import { useTranscriptStore } from "../stores/transcriptStore";
import { useAIActionsStore } from "../stores/aiActionsStore";
import { useQuestionStore } from "../stores/questionStore";
import { showToast } from "../stores/toastStore";
import type { DetectedQuestion, TranscriptSegment, TranscriptUpdateEvent } from "../lib/types";
import { useT } from "../i18n";
import { Tooltip } from "../ui/Tooltip";
import { ActionTip } from "./ActionTip";
import { TruncatedText } from "../ui/TruncatedText";
import { AskedBy, AskerDot } from "./AskedBy";
import { askerDisplayName, askerKeyOf, resolveAsker } from "../lib/questionAsker";
import { remoteSpeakerId } from "../lib/speakerLabels";
import { useSpeakerStore } from "../stores/speakerStore";

const isOtherParty = (speaker: string) => speaker === "Them" || speaker === "Interviewer";

// Chinese and Japanese question signals, kept in step with
// src-tauri/src/intelligence/question_detector.rs.
const CHINESE_QUESTION_WORDS = ["什么", "什麼", "怎么", "怎麼", "为什么", "為什麼", "哪", "谁", "誰", "多少", "如何"];
// A question word meaning "any" or "no matter" (没什么问题, 无论如何) doesn't ask anything.
const CHINESE_NON_QUESTION_PHRASES = [
  "没什么", "沒什麼", "什么都", "什麼都", "什么也", "什麼也", "不怎么", "不怎麼",
  "哪怕", "谁都", "誰都", "谁也", "誰也", "无论", "無論", "不管", "多多少少",
];
// A bare か also ends ordinary words (静か, 確か, とか).
const JAPANESE_QUESTION_ENDINGS = ["ですか", "ますか", "ませんか", "でしたか", "ましたか", "でしょうか", "ましょうか", "のか", "ないか"];

// A tag on its own ("Right?", "You know?") asks nothing the AI could answer.
const TAG_QUESTIONS = new Set([
  "right", "okay", "ok", "yeah", "yep", "yes", "no", "nope", "sure", "correct", "true", "really",
  "agreed", "alright", "all right", "huh", "hmm", "hm", "eh", "see", "you see", "you know",
  "isn't it", "sorry", "pardon", "hello", "cool", "good",
]);
const TAG_LEAD_INS = new Set(["and", "so", "but", "well", "oh", "um", "uh", "okay", "ok", "yeah", "yes", "no"]);

// Match a whole utterance only. Keep the same rules as the Rust detector,
// including for providers that finalize a question via a turn signal.
const CALL_CHECK = new RegExp(`^(?:${callChecks.join("|")})$`, "u");

// Mirror the native detector's word boundaries. Treat every user entry as plain text.
function questionWords(text: string): string[] {
  return text.toLowerCase().replace(/’/g, "'").split(/[\s,.。?？!！…;:¿¡"«»()—–]+/u)
    .map((word) => word.replace(/^['-]+|['-]+$/g, "")).filter(Boolean);
}

// The list belongs to the saved settings. Cache just its current normalized lookup
// so interim speech updates do not reparse every line.
let lastList = "";
let exclusions = new Set<string>();
function ignoredQuestion(words: string[]): boolean {
  if (!words.length) return false;
  const { ignoreCallChecks, ignoredQuestionPhrases } = useAIActionsStore.getState().configs.globalDefaults;
  const key = words.join(" ");
  if (ignoreCallChecks && CALL_CHECK.test(key)) return true;
  if (ignoredQuestionPhrases !== lastList) {
    lastList = ignoredQuestionPhrases;
    exclusions = new Set(lastList.split("\n").map((line) => questionWords(line).join(" ")));
  }
  return exclusions.has(key);
}

function isTagQuestion(sentence: string): boolean {
  const words = questionWords(sentence);
  if (ignoredQuestion(words)) return true;
  while (words.length > 1 && TAG_LEAD_INS.has(words[0])) words.shift();
  return TAG_QUESTIONS.has(words.join(" "));
}

function isCjkQuestion(sentence: string): boolean {
  const body = sentence.replace(/[.!。！…]+$/u, "");
  return /[吗嗎呢]$/u.test(body)
    || JAPANESE_QUESTION_ENDINGS.some((ending) => body.endsWith(ending))
    || (CHINESE_QUESTION_WORDS.some((word) => body.includes(word))
      && !CHINESE_NON_QUESTION_PHRASES.some((phrase) => body.includes(phrase)));
}

export function looksLikeQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (isTagQuestion(trimmed)) return false;
  if (/[?？]$/u.test(trimmed) || isCjkQuestion(trimmed)) return true;
  const lower = trimmed.toLowerCase();
  const qWords = [
    "what ", "how ", "why ", "when ", "where ", "who ", "which ",
    "can you", "could you", "would you", "do you", "are you",
    "is there", "have you", "tell me", "explain",
  ];
  return qWords.some((w) => lower.startsWith(w));
}

/**
 * The newest sentence of a transcript line. Lines grow into paragraphs, so a
 * question is usually the last sentence, not the whole line. A tag after it
 * does not count as the newest sentence.
 */
export function lastSentence(text: string): string {
  const sentences = text.trim().match(/[^.?!。？！\n]+[.?!。？！]*/gu) ?? [];
  let last = sentences.length - 1;
  while (last > 0 && isTagQuestion(sentences[last])) last--;
  return (sentences[last] ?? "").trim();
}

/**
 * Starts an automatic answer to `question` (a line's question), unless another
 * answer is running: then the question stays a card to click.
 */
function startAutoAnswer(
  request: LiveRequest, question: DetectedQuestion, segmentId: string | undefined, early: boolean, detail?: string,
) {
  if (!request.isCurrent()) return;
  const store = useQuestionStore.getState();
  const previous = store.autoAnswer;
  if (previous?.preparing?.() && (previous.segmentId !== segmentId || !sameQuestion(previous.question, question.text))) {
    // stopAutoAnswer releases an unsubmitted reservation synchronously.
    void stopAutoAnswer(previous);
  }
  if (answerRunning()) {
    store.addQuestion(question, segmentId);
    store.holdBack(segmentId, question.text);
    logAutoAnswer("held");
    return;
  }
  const requestId = request.id;
  store.beginAnswer(question, segmentId, requestId);
  const done = dispatchLiveRequest(request, question.text, early ? { preview: true } : {}).catch((error) => {
    if (!request.sameMeeting()) return;
    if (error instanceof LiveRequestError && request.sameAccess() &&
        useQuestionStore.getState().questions[0]?.pendingId === requestId) {
      showToast(error.message, "error");
    }
    useQuestionStore.getState().settleRequest(requestId, false);
    logAutoAnswer("held");
  });
  const preparing = () => request.preparing() && useStreamStore.getState().streamRequestId !== requestId;
  store.setAutoAnswer({ requestId, segmentId, question: question.text, early, done, preparing, agent: !!request.agent });
  logAutoAnswer(early ? "early" : "started", detail);
}

/** Event and timer callbacks have no command caller to report failures to.
 * A failed stop keeps its original native owner until the terminal event.
 * Don't retry or report the failure against a replacement meeting. */
function queueReaction(step: () => void | Promise<void>) {
  const current = meetingGuard();
  void inTurn(() => current() ? step() : undefined).catch(() => {
    if (current()) logAutoAnswer("held", "automatic decision failed");
  });
}

/** Native hints, Web Speech and local punctuation refer to the same
 * revision. A separate detection cannot lend its score to another text. */
function questionOf(segment: TranscriptSegment) {
  const hint = segment.detected_question ?? useQuestionStore.getState().detectionFor(segment.id, segment.text);
  if (hint && segment.text.trimEnd().endsWith(hint) && !ignoredQuestion(questionWords(hint))) return hint;
  const sentence = lastSentence(segment.text);
  return sentence && looksLikeQuestion(sentence) ? sentence : null;
}

function reconcileLine(seg: TranscriptSegment) {
  const store = useQuestionStore.getState();
  if (!seg.is_final || !isOtherParty(seg.speaker)) return;
  // A provider can rescore the same words. Invalidate only their checked
  // revision, using the same evidence path as a separate detector message.
  if (seg.detected_question) store.noteDetection(seg.id, seg.detected_question, seg.text);
  if (!store.checkLine(seg.id, seg.text)) return;
  const text = questionOf(seg);
  const question = text
    ? { grant: liveGrant("Assist"), text, confidence: 0.8, timestamp_ms: seg.timestamp_ms, source: seg.speaker, speakerKey: askerKeyOf(seg) }
    : null;
  const obsolete = store.reconcileFinal(seg.id, question);
  if (obsolete) {
    logAutoAnswer("withdrawn");
    queueReaction(() => stopAutoAnswer(obsolete));
  }
}

/** Auto-Answer for a line that carries the provider's turn signal. */
async function onTurnSignal(request: LiveRequest, seg: TranscriptSegment, signalAt: number) {
  if (!seg.turn || !request.sameMeeting()) return;
  // Capability changes can prevent new work, never the withdrawal of a
  // preview owned by this segment under a previous mode.
  const canStart = () => request.isCurrent() && useAIActionsStore.getState().configs.globalDefaults.autoTrigger;
  // Never send a screenshot for a speculative turn. Wait for the final question.
  if (seg.turn === "eager_end" && (request.agent || request.source || !canStart())) return;
  const store = useQuestionStore.getState();
  const question = questionOf(seg);
  const current = store.answerFor(seg.id) ?? null;
  if (!current && !canStart()) return;
  if (seg.turn === "eager_end" && current && !current.early) return;
  if (seg.turn === "end" && question && !store.claimFinal(seg.id, questionRevision(question))) return;
  const step = decideTurnStep(seg.turn, seg.id, question, current);
  if (step.kind === "none") return;
  if (step.kind === "confirm") {
    if (current) {
      useStreamStore.getState().confirmPreview(current.requestId);
      store.confirmAnswer(current);
    }
    logAutoAnswer("kept");
    return;
  }
  // A corrected final replaces its own earlier revision, even when the
  // first one arrived as a final rather than a tentative signal.
  if (current && (step.kind === "withdraw" || !sameQuestion(current.question, step.question))) {
    store.releaseAnswer(current);
    if (step.kind === "withdraw") store.holdBack(seg.id, current.question);
    logAutoAnswer("withdrawn");
    await stopAutoAnswer(current);
  }
  if (step.kind === "answer" && canStart()) {
    // The line as the store has it (its speaker settled), else the event's own copy.
    const stored = useTranscriptStore.getState().segments.find((s) => s.id === seg.id) ?? seg;
    const q = { text: step.question, confidence: 0.9, timestamp_ms: seg.timestamp_ms, source: seg.speaker, speakerKey: askerKeyOf(stored) };
    startAutoAnswer(request, q, seg.id, step.early, `${seg.turn}, ${Date.now() - signalAt} ms after the signal`);
  }
}

/** The overlay's question card, unless question detection is off. */
export function QuestionPanel() {
  const questionDetection = useAIActionsStore((s) => s.configs.globalDefaults.questionDetection);
  if (!questionDetection) return null;
  return (
    <div className="shrink-0 rounded-xl border border-info/10 bg-info/5 px-4 py-3">
      <QuestionDetector />
    </div>
  );
}

export function QuestionDetector() {
  const t = useT("overlay");
  const questions = useQuestionStore((s) => s.questions);
  const addQuestion = useQuestionStore((s) => s.addQuestion);
  const justMountedRef = useRef(true);
  const segments = useTranscriptStore((s) => s.segments);
  const autoTrigger = useAIActionsStore((s) => s.configs.globalDefaults.autoTrigger);
  const autoAnswerDelayMs = useAIActionsStore((s) => s.configs.globalDefaults.autoAnswerDelayMs);
  // Changes whenever the other party says more (a new line, or a line growing).
  const otherPartyActivity = useTranscriptStore((s) => {
    for (let i = s.segments.length - 1; i >= 0; i--) {
      const seg = s.segments[i];
      if (isOtherParty(seg.speaker)) return seg;
    }
    return undefined;
  });

  useEffect(() => {
    const p = onQuestionDetected((event) => {
      if (!isOtherParty(event.source)) return;
      if (!event.segment_id) {
        if (ignoredQuestion(questionWords(event.text))) return;
        addQuestion({ ...event, grant: liveGrant("Assist"), speakerKey: event.speaker_tag ? remoteSpeakerId(event.speaker_tag) : null });
        return;
      }
      const store = useQuestionStore.getState();
      const segment = useTranscriptStore.getState().segments.find(row => row.id === event.segment_id);
      store.noteDetection(event.segment_id, event.text, event.segment_text ?? segment?.text ?? event.text);
      if (segment) reconcileLine(segment);
    });
    return () => { p.then((u) => u()); };
  }, [addQuestion]);

  // Providers that detect turns (Cartesia, Deepgram Flux): answer on their
  // "done", or early on "probably done", instead of waiting for quiet.
  useEffect(() => {
    const onLine = ({ segment }: TranscriptUpdateEvent) => {
      if (!segment.turn || !isOtherParty(segment.speaker)) return;
      const store = useQuestionStore.getState();
      const question = questionOf(segment);
      if (segment.turn === "end" && question && store.hasFinal(segment.id, questionRevision(question))) return;
      const current = store.markTurnLine(segment.id);
      const at = Date.now();
      const grant = store.questions.find(q => q.segmentId === segment.id && sameQuestion(q.text, question))?.grant;
      const request = beginLiveRequest("Assist", {
        allowed: grant?.sources,
        eligible: () => current() && (!grant || grant.sameAccess())
          && useAIActionsStore.getState().configs.globalDefaults.autoTrigger
          && (!question || !ignoredQuestion(questionWords(question))),
      });
      queueReaction(() => current() ? onTurnSignal(request, segment, at) : undefined);
    };
    const updates = onTranscriptUpdate(onLine);
    const finals = onTranscriptFinal(onLine);
    return () => {
      updates.then((u) => u());
      finals.then((u) => u());
    };
  }, []);

  useEffect(() => {
    const store = useQuestionStore.getState();
    const { panelSeen, setPanelSeen, holdBackUnanswered } = store;
    for (const seg of segments) reconcileLine(seg);
    // Back from a layout switch or Settings: what is unanswered now can be
    // minutes old, so it stays a card to click rather than getting answered.
    if (justMountedRef.current && panelSeen) holdBackUnanswered();
    justMountedRef.current = false;
    setPanelSeen();
  }, [segments, addQuestion, autoTrigger]);

  const handleAssist = useCallback((index: number) => {
    const question = questions[index];
    if (!question) return;
    // Clicking the same card must not replay a running agent task.
    const store = useQuestionStore.getState();
    if (sameQuestion(store.autoAnswer?.question, question.text) &&
        (store.autoAnswer?.agent ? answerRunning() : autoAnswerRunning() && !requestForAction("Assist"))) return;
    if (question.pendingId && question.pendingId !== store.autoAnswer?.requestId) return;
    const request = beginLiveRequest("Assist", { manual: true });
    store.beginAnswer(question, question.segmentId, request.id);
    submitManual(request, question.text).catch((err) => {
      if (!request.sameMeeting()) return;
      useQuestionStore.getState().settleRequest(request.id, false);
      const message = isRefused(err) ? t("questions.stillRunning") : t("questions.generateFailed");
      showToast(err instanceof LiveRequestError ? err.message : message, "error");
    });
  }, [questions, t]);

  const handleDismiss = useCallback((index: number, e: React.MouseEvent) => {
    e.stopPropagation();
    useQuestionStore.getState().dismiss(index);
  }, []);

  const latest = questions.length > 0 ? questions[0] : null;
  // The asker's name for the card's spoken label (a screen reader reads the card as one button).
  const speakers = useSpeakerStore((s) => s.speakers);
  const latestAsker = resolveAsker(latest?.speakerKey, speakers);
  const asked = latestAsker ? t("questions.askedBy", { name: askerDisplayName(latestAsker, t) }) : null;
  const previousQuestions = questions.slice(1, 4);

  // Auto-Trigger: answer the newest question once the other party has been
  // quiet for a moment. More words from them restart the wait. Lines from a
  // provider that detects turns are answered on its signals instead.
  const speaking = otherPartyActivity && (!otherPartyActivity.is_final || !!otherPartyActivity.pending_text);
  const waiting = autoTrigger && !speaking && !!latest && !latest.assisted && !latest.pendingId && !latest.heldBack
    && !useQuestionStore.getState().isTurnLine(latest.segmentId);
  useEffect(() => {
    if (!waiting) return;
    const eligible = () => {
      if (!useAIActionsStore.getState().configs.globalDefaults.autoTrigger) return false;
      if (ignoredQuestion(questionWords(latest.text))) return false;
      if (!latest.segmentId) return true;
      const line = useTranscriptStore.getState().segments.find(s => s.id === latest.segmentId);
      return !!line && line.is_final && !line.pending_text && sameQuestion(questionOf(line), latest.text);
    };
    // This is a waiting question, not an admitted turn. Resolve the latest model
    // and capture selection at dispatch without transferring it to a new grant.
    const waitingRequest = latest.grant ?? liveGrant("Assist");
    // The timer may have fired but still be waiting in the decision queue.
    // More speech cancels that decision too, even within the same meeting.
    let cancelled = false;
    const timer = setTimeout(() => queueReaction(() => {
      if (cancelled || !waitingRequest.sameMeeting() || !eligible()) return;
      const store = useQuestionStore.getState();
      const q = store.questions[0];
      if (!q || q.segmentId !== latest.segmentId || q.text !== latest.text || q.assisted ||
          q.pendingId || q.heldBack || store.isTurnLine(q.segmentId)) return;
      if (!waitingRequest.sameAccess()) {
        store.holdBack(q.segmentId, q.text);
        return;
      }
      const request = beginLiveRequest("Assist", { eligible, allowed: waitingRequest.sources });
      if (q.segmentId && !store.claimFinal(q.segmentId, questionRevision(q.text))) return;
      startAutoAnswer(request, q, q.segmentId, false, "after the quiet wait");
    }), autoAnswerDelayMs);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [waiting, autoAnswerDelayMs, latest?.grant, latest?.text, latest?.segmentId, otherPartyActivity?.id, otherPartyActivity?.text, otherPartyActivity?.pending_text]);

  // A narrow card (a narrow dock column) puts the Assist button on its own line.
  const [cardRef, card] = useElementSize<HTMLDivElement>();
  const narrow = card.w > 0 && card.w < NARROW_CARD_PX;

  return (
    <div className="flex flex-col gap-2.5" role="region" aria-label={t("questions.region")}>
      {/* Latest question — prominent card */}
      <div
        ref={cardRef}
        className={`group flex items-start gap-3 rounded-lg transition-all duration-200 ${narrow ? "flex-wrap" : ""} ${
          latest ? "cursor-pointer hover:bg-info/10 question-card-enter" : ""
        }`}
        onClick={() => latest && handleAssist(0)}
        onKeyDown={(e) => { if (latest && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); handleAssist(0); } }}
        role={latest ? "button" : undefined}
        tabIndex={latest ? 0 : undefined}
        aria-label={latest ? t(latest.assisted ? "questions.cardAnswered" : "questions.cardAssist", { text: asked ? `${asked}: ${latest.text}` : latest.text }) : undefined}
      >
        <div className="relative mt-0.5 shrink-0" aria-hidden="true">
          <HelpCircle className={`h-5 w-5 transition-colors ${latest ? "text-info" : "text-muted-foreground/50"}`} />
          {latest && !latest.assisted && (
            <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-info animate-pulse" />
          )}
          {latest?.assisted && (
            <span className="absolute -top-0.5 -right-0.5 flex h-3 w-3 items-center justify-center rounded-full bg-success">
              <Check className="h-2 w-2 text-white" />
            </span>
          )}
        </div>

        <div className="flex-1 min-w-0">
          {latest ? (
            <>
              <AskedBy speakerKey={latest.speakerKey} />
              <p className="text-sm leading-relaxed font-medium text-foreground/90">
                &ldquo;{latest.text}&rdquo;
              </p>
            </>
          ) : (
            <p className="text-xs text-muted-foreground/50">
              {t("questions.listening")}
            </p>
          )}
        </div>

        {latest && (
          <div className={`flex shrink-0 items-center gap-1 ${narrow ? "basis-full justify-end" : ""}`}>
            <Tooltip content={<ActionTip name={t("questions.assist")} help={t("questions.help.assist")} />}>
              <button
                onClick={(e) => { e.stopPropagation(); handleAssist(0); }}
                aria-busy={!!latest.pendingId}
                aria-label={latest.assisted ? t("questions.alreadyAnswered") : t("questions.getAssistance")}
                className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-all duration-150 cursor-pointer ${
                  latest.assisted
                    ? "bg-success/10 border border-success/20 text-success"
                    : "bg-info/10 border border-info/20 text-info hover:bg-info/20"
                }`}
              >
                {latest.pendingId ? (
                  <Clock className="h-3.5 w-3.5 animate-pulse" aria-hidden="true" />
                ) : latest.assisted ? (
                  <><Check className="h-3.5 w-3.5" aria-hidden="true" />{t("questions.answered")}</>
                ) : (
                  <><Sparkles className="h-3.5 w-3.5" aria-hidden="true" />{t("questions.assist")}</>
                )}
              </button>
            </Tooltip>
            <Tooltip content={<ActionTip name={t("questions.dismiss")} help={t("questions.help.dismiss")} />}>
              <button
                onClick={(e) => handleDismiss(0, e)}
                aria-label={t("questions.dismiss")}
                className="rounded-lg p-1.5 text-muted-foreground/30 opacity-0 transition-all duration-150 hover:bg-destructive/10 hover:text-destructive group-hover:opacity-100 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </Tooltip>
          </div>
        )}
      </div>

      {/* Previous questions — compact list */}
      {previousQuestions.length > 0 && (
        <div className="flex flex-col gap-1">
          {previousQuestions.map((q, idx) => {
            const realIdx = idx + 1;
            return (
              <div
                key={`q-${realIdx}-${q.timestamp_ms}`}
                className={`group/q flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-all duration-150 question-card-enter ${
                  q.assisted
                    ? "bg-success/5 border border-success/10"
                    : "bg-card/20 hover:bg-card/40 hover:border-border/20 cursor-pointer"
                }`}
                onClick={() => !q.assisted && handleAssist(realIdx)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); handleAssist(realIdx); } }}
              >
                <div className="shrink-0">
                  {q.assisted ? (
                    <div className="flex h-4 w-4 items-center justify-center rounded-full bg-success/20">
                      <Check className="h-2.5 w-2.5 text-success" />
                    </div>
                  ) : (
                    <div className="flex h-4 w-4 items-center justify-center rounded-full bg-muted/30">
                      <Clock className="h-2.5 w-2.5 text-muted-foreground/60" />
                    </div>
                  )}
                </div>

                <AskerDot speakerKey={q.speakerKey} />
                <TruncatedText text={q.text} className={`flex-1 text-xs leading-snug transition-colors ${
 q.assisted
 ?"text-success/70 font-medium"
 :"text-muted-foreground/60 group-hover/q:text-foreground/80"
 }`} />

                {!q.assisted && (
                  <Sparkles className="h-3 w-3 shrink-0 text-info/0 group-hover/q:text-info/60 transition-colors" />
                )}
                <Tooltip content={t("questions.dismiss")}>
                  <button
                    onClick={(e) => handleDismiss(realIdx, e)}
                    aria-label={t("questions.dismiss")}
                    className="rounded p-0.5 text-muted-foreground/0 opacity-0 transition-all duration-150 hover:bg-destructive/10 hover:text-destructive group-hover/q:opacity-100 group-hover/q:text-muted-foreground/30 cursor-pointer"
                  >
                    <X className="h-3 w-3" aria-hidden="true" />
                  </button>
                </Tooltip>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
