import React, { useEffect, useRef, useState } from "react";
import { Clock3, Eye, EyeOff, Mic, Play, RotateCcw, Sparkles, Square } from "lucide-react";
import { api } from "../api.js";
import { Result } from "../PracticeObjective.jsx";
import { RECORDER_OPTIONS } from "./recording.js";
import { useToast } from "../components/toast.jsx";
import { Button } from "../components/Button.jsx";
import TaskTips, { AI_SCORING_NOTE } from "./TaskTips.jsx";
import MyRecordings from "./MyRecordings.jsx";
import { mediaUrl } from "../mediaUrl.js";
import { recordedPeakLevel, rmsOf, SILENT_RECORDING_PEAK } from "./voiceActivity.js";
import {
  MOCK_SPEAKING_ANSWER_SECONDS, mockSpeakingTiming, readQuestionTimer, useMockNext, writeQuestionTimer
} from "./mockTimers.js";

const SPEAKING_DURATION_LIMITS = {
  "read-aloud": 40,
  "repeat-sentence": 30,
  "describe-image": 40,
  // Listed explicitly rather than left to fall through to DEFAULT_SPEAKING_DURATION_LIMIT, even
  // though the value is the same: this task's 40s is a deliberate choice, and leaving it implicit
  // would silently change it the next time the default moves.
  "respond-to-situation": 40,
  "answer-short-question": 10,
};
const DEFAULT_SPEAKING_DURATION_LIMIT = 40;

// Tasks that run themselves, the way the real exam does: the prompt audio finishing is the start
// signal, the duration limit is the stop signal, and the answer is sent without the student
// touching a record button. Every other speaking task keeps the manual Start/Stop controls.
const AUTO_RECORD_TYPES = new Set(["repeat-sentence"]);

// Mock test only: one take, as in the real exam. Once the student starts recording there is no
// Stop, no re-record and no replay — the only action is Submit, which ends the recording and sends
// it. Reaching the answer time limit submits it by itself, the way Repeat Sentence already does.
// Practice is unaffected (Start / Stop / Replay / Re-do as before).
const ONE_TAKE_MOCK_TYPES = new Set(["read-aloud", "describe-image", "answer-short-question", "respond-to-situation"]);

// Practice only. A preparation countdown that starts on its own when the question opens; when it
// reaches zero the recording starts automatically and runs for its own, separate answer time.
// The student can still press Start Recording to end preparation early. At the end of the answer
// time the recording stops exactly as before (the student then reviews and submits it).
// Not applied in a mock test (testSessionId), whose timing is left exactly as it was.
const PREP_TIMED_TASKS = {
  "read-aloud": { prepSeconds: 30, answerSeconds: 30 },
  "describe-image": { prepSeconds: 30, answerSeconds: 30 }
};

// Practice only. Tasks whose recording (and so its existing response timer) starts by itself the
// moment the question audio finishes playing. Unlike AUTO_RECORD_TYPES the Start/Stop controls stay
// and nothing is submitted automatically — only the start is automatic.
const RECORD_AFTER_AUDIO_TYPES = new Set(["respond-to-situation"]);

// How long to wait for a microphone that reports itself muted to start delivering audio. Covers a
// Bluetooth profile switch, which is the slowest case, with room to spare.
const MIC_WAKE_TIMEOUT_MS = 2000;
// An auto-flow task opens the microphone the instant the prompt audio ends, so it asks for the
// device while the earphone is still busy being a speaker. This pause lets the output side settle
// before the input side is claimed — the one thing a manual Start Recording press gave for free.
const AUTO_RECORD_SETTLE_MS = 300;
// Consecutive speech-preview sessions that end having heard nothing at all before the preview is
// declared unavailable, and the length below which an empty session counts as a failure rather
// than as a student who simply has not started speaking yet.
//
// Both halves matter. A microphone the speech service cannot hear ends sessions back to back in
// milliseconds; a student thinking, pausing between clauses, or waiting a beat before answering
// produces sessions that last seconds. Counting only the fast-failing ones is what keeps the
// preview from switching itself off on somebody who is merely quiet for a moment.
const MAX_SILENT_PREVIEW_SESSIONS = 4;
const QUICK_FAIL_SESSION_MS = 1200;

// Which English the preview is told to expect. Chrome's recognizer is markedly more accurate when
// the variety matches the speaker — en-IN on Indian English, en-GB on British, and so on — and
// the student's own browser locale is the best evidence available here. Anything that is not
// English falls back to en-US rather than asking the recognizer for a language the student is not
// being tested in. This only affects the on-screen preview; the score comes from the server's
// transcript of the recording itself.
export function previewLanguage(locale = globalThis.navigator?.language) {
  return /^en([-_]|$)/i.test(String(locale || "")) ? String(locale).replace("_", "-") : "en-US";
}

// The five states a speaking attempt moves through, and what each one tells the student. The
// disclosure about transcript-only evaluation lives in READY, where it is read before recording
// rather than after — it is the one thing a student needs to know up front.
const RECORD_STATES = {
  ready: {
    label: "Ready",
    title: "Record your answer",
    note: "Speak naturally and clearly. Your browser can transcribe speech when supported. Only your transcript is evaluated — pronunciation and audio quality are not analyzed."
  },
  recording: {
    label: "Recording",
    title: "Recording...",
    note: "Keep speaking until you are finished, or stop early when you are done."
  },
  recorded: {
    label: "Recorded",
    title: "Ready to submit",
    note: "Replay it if you want to check, or send it for AI feedback."
  },
  evaluating: {
    label: "Evaluating",
    title: "Scoring your answer",
    note: "Your transcript is being evaluated. This usually takes a few seconds."
  },
  result: {
    label: "Scored",
    title: "Evaluation complete",
    note: "Your feedback is below. Re-do the question to try again."
  }
};

// Earphones and headsets do not hand over their microphone instantly. A Bluetooth headset is in
// playback mode (A2DP) while the prompt audio is playing and has to renegotiate to headset mode
// (HFP) the moment the microphone is opened; a wired headset's input has to be selected. For that
// window the browser hands back a track that exists but is MUTED — it carries silence, and
// `muted` is precisely the browser's flag for "this track is not delivering data right now".
//
// Recording through that window is what loses the start of a spoken answer, and it is also what
// leaves the browser's speech preview with nothing to transcribe. So the recorder waits for the
// track to go live first. The cap matters as much as the wait: a microphone that never unmutes
// (a dead or hardware-muted headset) must still produce a recording, so the student gets the
// honest "we couldn't hear any sound" message afterwards rather than a screen that never starts.
export function waitForLiveMicTrack(track, timeoutMs = MIC_WAKE_TIMEOUT_MS) {
  if (track?.muted !== true || typeof track.addEventListener !== "function") return Promise.resolve();
  return new Promise((resolve) => {
    const settled = () => {
      clearTimeout(timer);
      track.removeEventListener?.("unmute", settled);
      resolve();
    };
    const timer = setTimeout(settled, timeoutMs);
    track.addEventListener("unmute", settled);
  });
}

// A fixed seed, so the waveform is a stable shape rather than re-randomising on every render.
const RECORD_WAVE = [26, 48, 70, 38, 88, 56, 94, 44, 66, 82, 34, 72, 50, 90, 40, 62, 78, 30, 58, 86];

function formatMMSS(milliseconds) {
  const total = Math.max(0, Math.ceil(milliseconds / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

export default function Speaking({
  type,
  question,
  testSessionId,
  onAnswered,
  existingResult,
  // PTE Core Mock Test only (pages/CoreMock.jsx). `timedMock` turns on the strict timed flow below;
  // `onTimedComplete` is told when this question's time is over (answer submitted, or none given);
  // `mockNextRef` receives what the mock's Next button must do first.
  timedMock = false,
  onTimedComplete,
  mockNextRef,
  // Told (questionId, allowed) whether the mock's Next button may be used right now: only while
  // recording is actually running, or to resend a recording whose submit failed.
  onMockNextAllowed,
}) {
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [blob, setBlob] = useState(null);
  const [transcript, setTranscript] = useState("");
  // Display only: the live microphone level while recording. It never decides whether a recording
  // is accepted -- that is judged on the recorded audio itself, in submit().
  const [micLevel, setMicLevel] = useState(0);
  const [problem, setProblem] = useState("");
  // The words shown while speaking are the browser's own live preview: a draft for the student
  // to follow along with, never what is scored. "unavailable" = this browser has no speech
  // recognition (or refused to use it); "no-audio" = the preview ran but the microphone never
  // reached it, which is what an earphone handing over its microphone looks like. The two are
  // told apart because only one of them is something the student can do anything about.
  // Recording and scoring are unaffected either way.
  const [previewState, setPreviewState] = useState("idle");
  // The server's transcript of the uploaded recording, which replaces the preview once the
  // answer has been evaluated. It is the text the answer was scored on.
  const [serverText, setServerText] = useState("");
  const meterRef = useRef(null);
  const micLabelRef = useRef("");
  // Which input the browser actually gave us. Deliberately NOT shown next to the level meter:
  // the raw device string Windows reports ("Communications - Microphone (2- Realtek(R) Audio)")
  // is noise on a screen the student is trying to concentrate on. It is kept for the one place it
  // earns its space — the message shown when no sound is reaching the preview at all, where
  // naming the input is the whole point.
  const [micName, setMicName] = useState("");
  // Cleared on unmount. start() now awaits the microphone waking up, so by the time it is ready to
  // record the component may be gone — navigating between mock questions mid-start, for instance.
  const aliveRef = useRef(true);
  // Which start attempt is the current one. Bumped by every start() and every reset, and checked
  // after the awaits in start(), so a take abandoned while the microphone was still handing over
  // releases the device instead of recording into a question the student has already left.
  // resettingRef cannot answer this: it is cleared on a zero-delay timeout, which has long since
  // fired by the time a headset finishes waking up.
  const startTokenRef = useRef(0);
  const [result, setResult] = useState(() => existingResult || null);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState(false);
  // Describe Image, Respond to a Situation, and Answer Short Question only — no other Speaking
  // type has ever shown a reference answer. Resets to hidden automatically on every new question
  // because PracticeTask remounts this component via key={question._id}, the same mechanism that
  // already resets recording/result state.
  const [showAnswer, setShowAnswer] = useState(false);
  // Repeat Sentence's Transcript button. The transcript is the answer key, so the server never
  // sends it with the question — it is fetched the first time the student asks, then kept for the
  // rest of this question. Not offered in a mock test (testSessionId), which is closed-book.
  const [referenceText, setReferenceText] = useState(null);
  const [showTranscript, setShowTranscript] = useState(false);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  // Lets the student hear back what they just recorded before submitting it. Derived from `blob`
  // rather than created alongside it, so the one cleanup below covers every way a recording can
  // go away — a new take, Re-do clearing it, or the component unmounting — instead of each of
  // those having to remember to revoke the URL itself.
  const [replayUrl, setReplayUrl] = useState(null);
  const replayRef = useRef(null);
  const recorder = useRef(null);
  const chunks = useRef([]);
  const timer = useRef(null);
  const recognition = useRef(null);
  const elapsed = useRef(0);
  // Holds the live getUserMedia stream while a recording is in progress, so it can be released
  // directly on unmount without going through MediaRecorder's stop()/onstop pipeline (which would
  // otherwise create a new blob/would-be object URL after the component is already gone).
  const activeStreamRef = useRef(null);
  // Set while resetQuestion() is stopping an in-progress recording, so the recorder's onstop (and
  // any late speech-recognition result) fired by that stop() don't repopulate blob/transcript
  // right after the reset just cleared them.
  const resettingRef = useRef(false);
  const prepTiming = !testSessionId ? PREP_TIMED_TASKS[question?.type] || null : null;
  // Preparation seconds left, or null when no preparation countdown is running. Starts at the full
  // preparation time, so the very first paint already shows the countdown rather than flashing the
  // answer limit for a frame before the countdown effect below runs.
  const [prepRemaining, setPrepRemaining] = useState(() =>
    prepTiming && question?._id ? prepTiming.prepSeconds : null);
  // Bumped by Re-do so a fresh preparation countdown begins for the new attempt.
  const [prepCycle, setPrepCycle] = useState(0);
  const prepTimerRef = useRef(null);
  // The latest start(), so the countdown's interval never calls a stale render's copy.
  const startRef = useRef(null);
  // Set by the question audio ending, so start() gives an earphone a moment to switch from
  // speaker to microphone — the same settle Repeat Sentence's automatic start already uses.
  const settleBeforeStartRef = useRef(false);
  // PTE Core Mock Test's strict timing, for every speaking question: 30 seconds to prepare (after
  // the prompt audio, where there is one), then 30 seconds of recording, then the answer is
  // submitted by itself. No early start, stop or submit. Driven by stored deadlines (mockTimers.js)
  // so a refresh resumes the time that is left instead of restarting it.
  const mockTimed = Boolean(testSessionId && timedMock);
  const limit = mockTimed
    ? MOCK_SPEAKING_ANSWER_SECONDS
    : prepTiming
    ? prepTiming.answerSeconds
    : SPEAKING_DURATION_LIMITS[question?.type] || DEFAULT_SPEAKING_DURATION_LIMIT;
  // This task's mock timing (mockTimers.js): Repeat Sentence prepares for 3 seconds BEFORE its audio
  // and records right after it; every other task prepares for 30 seconds after its audio.
  const mockTiming = mockSpeakingTiming(question?.type);
  // "before" (Repeat Sentence's preparation, before its audio), "listen" (waiting for the prompt
  // audio), "prep", "record" or "done"; null outside the timed mock.
  const [mockPhase, setMockPhase] = useState(() => (mockTimed ? (existingResult ? "done" : null) : null));
  // The prompt audio element: Repeat Sentence plays it when its preparation ends, and the
  // microphone never opens while it is playing.
  const promptAudioRef = useRef(null);
  // Whole seconds left in the current phase.
  const [mockLeft, setMockLeft] = useState(null);
  // This question's time is over and has been dealt with — set once, so it is never done twice.
  const mockFinishedRef = useRef(false);
  // Recording for the answer window has been asked for (at most once per mount).
  const mockRecordRequestedRef = useRef(false);
  const finishMockRef = useRef(null);
  // Set from the moment the recording is being stopped for submission (by the timer or by Next)
  // until that submit has succeeded, failed, or the question was left unanswered. While set, Next
  // cannot run, so a finish can never start twice or be left behind half done.
  const [mockFinishing, setMockFinishing] = useState(false);
  const mockFinishingRef = useRef(false);
  // Display only: the student ended the recording early with Next (the chip then reads
  // "Submitting…" rather than "Time's up" while that finish is in progress).
  const [mockEndedEarly, setMockEndedEarly] = useState(false);
  // Resolves the recording finalized by the recorder's onstop, for a Next that is waiting on it.
  const blobWaiterRef = useRef(null);
  // Repeat Sentence (see AUTO_RECORD_TYPES) drives itself: the prompt audio ending arms the
  // recorder, and the take is submitted either when the limit runs out or when the student says
  // they are done — so it shows no Start/Stop Recording button at all. Conditional on the clip
  // actually being there: without one there is nothing to end, and dropping the record button
  // would leave a question with missing audio impossible to answer at all.
  // Not in the timed mock, where the preparation and answer timers below decide when to record.
  const autoFlow = !mockTimed && AUTO_RECORD_TYPES.has(question?.type) && Boolean(question?.audioUrl);
  // See ONE_TAKE_MOCK_TYPES. Mock questions outside the timed PTE Core flow only: the timed flow
  // (mockTimed) is already one take, with its own fixed preparation and recording times and no
  // Start / Stop / Submit buttons at all.
  const oneTake = Boolean(testSessionId) && !mockTimed && ONE_TAKE_MOCK_TYPES.has(question?.type);
  // Tasks whose take is sent by Submit while still recording, and by itself at the time limit.
  const submitsWhileRecording = autoFlow || oneTake;
  // Respond to a Situation in practice: the question audio ending starts the recording.
  const recordAfterAudio = !testSessionId && RECORD_AFTER_AUDIO_TYPES.has(question?.type) && Boolean(question?.audioUrl);
  // Set once the prompt audio has armed the recorder, so replaying the audio (its controls stay
  // available) cannot start a second take over the top of the one already recorded. Cleared on
  // Re-do, and on a failed start, so the student can always get another attempt.
  const autoStartedRef = useRef(false);
  // Set when the current recording should be submitted the moment it finalizes. The blob only
  // exists after MediaRecorder's onstop, so the submit waits for it in the effect below rather
  // than racing stop().
  const autoSubmitRef = useRef(false);

  // Guarantees the microphone is released if this component unmounts while still recording —
  // e.g. navigating to another Mock Test question mid-recording. Stopping the tracks directly
  // (rather than calling recorder.current.stop()) avoids triggering onstop after unmount, which
  // would otherwise finalize a blob/object URL that nothing is left to clean up.
  function stopMeter() {
    if (!meterRef.current) return;
    clearInterval(meterRef.current.timer);
    try { meterRef.current.ctx.close?.(); } catch { /* already closed */ }
    meterRef.current = null;
    setMicLevel(0);
  }

  function startMeter(stream) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    try {
      const ctx = new Ctx();
      Promise.resolve(ctx.resume?.()).catch(() => {});
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      ctx.createMediaStreamSource(stream).connect(analyser); // analyser only: never played back
      const samples = new Float32Array(analyser.fftSize);
      const timer = setInterval(() => {
        analyser.getFloatTimeDomainData(samples);
        setMicLevel(Math.min(1, rmsOf(samples) * 6));
      }, 100);
      meterRef.current = { timer, ctx };
    } catch {
      meterRef.current = null; // a convenience only
    }
  }

  useEffect(() => {
    // Set on the way IN as well as cleared on the way out. StrictMode runs this effect mount →
    // cleanup → mount in development, so a flag only ever cleared in the cleanup stays false for
    // the whole life of the component — and every guard that reads it silently refuses to work.
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      stopMeter();
      clearInterval(timer.current);
      activeStreamRef.current?.getTracks().forEach((track) => track.stop());
      activeStreamRef.current = null;
      recorder.current = null;
      const speech = recognition.current;
      recognition.current = null; // cleared first: it marks the recognizer's end as deliberate
      try { speech?.stop(); } catch { /* already stopped */ }
    };
  }, []);

  useEffect(() => {
    // Guarded rather than assumed: replay is a convenience, so a context without the Blob
    // object-URL APIs should simply not offer it. Calling through unguarded threw during render
    // and took the whole speaking task down with it — recording and submitting included.
    if (!blob || typeof URL.createObjectURL !== "function") {
      setReplayUrl(null);
      return undefined;
    }
    const url = URL.createObjectURL(blob);
    setReplayUrl(url);
    return () => URL.revokeObjectURL?.(url);
  }, [blob]);

  // Sends an auto-flow take as soon as the recording it was flagged for has finalized. The flag is
  // cleared before submitting, so a failed submit leaves the recording on screen with a working
  // Submit button rather than retrying itself.
  useEffect(() => {
    if (!blob || !autoSubmitRef.current) return;
    autoSubmitRef.current = false;
    submit();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed to the finished recording only
  }, [blob]);

  function stop() {
    if (!recorder.current) return;
    clearInterval(timer.current);
    stopMeter();
    recorder.current.stop();
    recorder.current = null;
    const speech = recognition.current;
    recognition.current = null; // cleared first: it marks the recognizer's end as deliberate
    try { speech?.stop(); } catch { /* already stopped */ }
    setRecording(false);
  }

  function start() {
    const token = (startTokenRef.current += 1);
    // Read once, here, so a manual press later never inherits a pause meant for the audio ending.
    const settleFirst = autoFlow || settleBeforeStartRef.current;
    settleBeforeStartRef.current = false;
    setResult(null);
    setBlob(null);
    setTranscript("");
    setServerText("");
    setProblem("");
    chunks.current = [];
    elapsed.current = 0;
    // Checked rather than optional-chained. `navigator.mediaDevices?.getUserMedia(...)` reads
    // safely but then calls .then() on undefined, which throws synchronously -- before the
    // .catch() at the end of this chain is attached, so the user would see nothing happen at all.
    // mediaDevices is absent on any non-secure origin, which is the usual way this is hit.
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      toast.error("Recording is not supported in this browser. Try Chrome, Edge or Safari over https.");
      // Timed mock: nothing can be recorded, so the answer time ends now instead of waiting.
      endMockAnswerWindowNow();
      return;
    }
    navigator.mediaDevices
      // Echo cancellation and noise suppression are asked for explicitly rather than left to the
      // browser's default: a student wearing earphones is listening to the prompt on the same
      // device that is about to record them, and without these the headset's own feed of that
      // prompt audio can be captured alongside their voice.
      .getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
      .then(async (stream) => {
        // Assigned before the await, so unmounting mid-start still releases the device.
        activeStreamRef.current = stream;
        const track = stream.getAudioTracks?.()[0];
        micLabelRef.current = track?.label || "";
        setMicName(track?.label || "");
        // The device handover. See waitForLiveMicTrack: a headset's microphone is not ready the
        // instant getUserMedia resolves, and recording into that gap is silence.
        if (settleFirst) await new Promise((resolve) => setTimeout(resolve, AUTO_RECORD_SETTLE_MS));
        await waitForLiveMicTrack(track);
        // Gone, reset, or already recording via another path while we waited: release and stop.
        if (!aliveRef.current || token !== startTokenRef.current || recorder.current) {
          stream.getTracks().forEach((t) => t.stop());
          if (activeStreamRef.current === stream) activeStreamRef.current = null;
          return;
        }
        const mediaRecorder = new MediaRecorder(stream, RECORDER_OPTIONS);
        recorder.current = mediaRecorder;
        mediaRecorder.ondataavailable = (event) => {
          if (event.data.size) chunks.current.push(event.data);
        };
        mediaRecorder.onstop = () => {
          stream.getTracks().forEach((track) => track.stop());
          activeStreamRef.current = null;
          if (!resettingRef.current) {
            // Take the type from the recorder, not a hardcoded "audio/webm". RECORDER_OPTIONS
            // deliberately sets no mimeType, so each browser picks its own: Chrome and Firefox
            // produce WebM, Safari and iOS produce MP4. Labelling an MP4 recording as WebM meant
            // it was stored with a .webm extension and an audio/webm content type, so playback
            // would be served bytes that contradict their declared format.
            // Without the codecs parameter: browsers report "audio/webm;codecs=opus" (Chrome) or
            // "audio/mp4;codecs=..." (Safari), and the server's allow-list matches the base type.
            const type = (mediaRecorder.mimeType || "audio/webm").split(";")[0].trim();
            const finished = new Blob(chunks.current, { type });
            setBlob(finished);
            // A timed-mock Next waiting for this recording (stopAndCollect) gets it directly.
            const waiter = blobWaiterRef.current;
            blobWaiterRef.current = null;
            waiter?.(finished);
          }
        };
        mediaRecorder.start();
        startMeter(stream);
        setRecording(true);
        setSeconds(0);
        // Timed mock: the 30 seconds count from the moment recording actually begins (after any
        // microphone permission prompt or hand-over), and are stored, so a refresh keeps the same
        // deadline rather than starting a new one.
        if (mockTimed && question?._id && !readQuestionTimer(testSessionId, question._id).answerEndsAt) {
          writeQuestionTimer(testSessionId, question._id, { answerEndsAt: Date.now() + MOCK_SPEAKING_ANSWER_SECONDS * 1000 });
        }
        timer.current = setInterval(() => {
          elapsed.current += 1;
          setSeconds(elapsed.current);
          // In the timed mock the stored deadline stops the recording (see the timed-mock effect).
          if (!mockTimed && elapsed.current >= limit) {
            // Running out of time is the end of an auto-flow (or mock one-take) attempt, not a
            // pause: the take goes off for scoring by itself, exactly as it does in the real test.
            if (submitsWhileRecording) autoSubmitRef.current = true;
            stop();
          }
        }, 1000);
        // Live preview. Entirely separate from the recorder: nothing here can start, stop or
        // restart MediaRecorder, and any failure only switches the preview off.
        const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SpeechRecognition) {
          setPreviewState("unavailable");
        } else {
          setPreviewState("listening");
          let earlier = ""; // text of sessions the browser has already ended, kept across restarts
          let silentSessions = 0; // consecutive fast failures — see MAX_SILENT_PREVIEW_SESSIONS
          const listen = () => {
            const speech = new SpeechRecognition();
            let session = ""; // everything this session has heard so far, rebuilt from its whole list
            const openedAt = Date.now();
            speech.continuous = true;
            speech.interimResults = true;
            speech.lang = previewLanguage();
            speech.onresult = (event) => {
              if (resettingRef.current || recognition.current !== speech) return;
              // Repeat Sentence (timed mock): anything heard while the question audio is playing is
              // the question, not the answer — never taken into the transcript.
              const prompt = promptAudioRef.current;
              if (mockTimed && mockTiming.lockPromptAudio && prompt && !prompt.paused && !prompt.ended) return;
              // Rebuilt from the full result list every time rather than appended to: a phrase that
              // turns from interim into final is the same list entry, so it can never appear twice.
              let heard = "";
              for (let i = 0; i < event.results.length; i += 1) heard += `${event.results[i][0]?.transcript || ""} `;
              session = heard;
              setTranscript(`${earlier} ${session}`.replace(/\s+/g, " ").trim());
            };
            speech.onerror = (event) => {
              if (["not-allowed", "service-not-allowed", "audio-capture", "network", "language-not-supported"].includes(event?.error)) {
                if (recognition.current === speech) recognition.current = null; // do not restart
                // "audio-capture" means the service could not get the microphone at all — a
                // device problem the student can act on, not a browser that cannot do previews.
                setPreviewState(event?.error === "audio-capture" ? "no-audio" : "unavailable");
              }
            };
            speech.onend = () => {
              // Browsers end a session by themselves after a pause. Natural pauses must not end
              // the preview, so while the student is still recording a new session continues it.
              if (recognition.current !== speech) return;
              earlier = `${earlier} ${session}`.replace(/\s+/g, " ").trim();
              // A microphone the speech service cannot hear — an earphone still handing over, or
              // one the service was not given — ends session after session instantly. Restarting
              // for ever leaves "Listening..." on screen for the whole answer and never admits
              // that no words are coming, so the preview gives up and says so instead.
              //
              // Only sessions that BOTH heard nothing and died immediately count. A session that
              // ran its course without words is a student pausing, not a broken microphone, and
              // cutting their preview off for thinking was the bug this clause is written against.
              const failedFast = !session.trim() && Date.now() - openedAt < QUICK_FAIL_SESSION_MS;
              silentSessions = failedFast ? silentSessions + 1 : 0;
              if (silentSessions >= MAX_SILENT_PREVIEW_SESSIONS) {
                recognition.current = null;
                setPreviewState("no-audio");
                return;
              }
              try { listen(); } catch { recognition.current = null; setPreviewState("unavailable"); }
            };
            recognition.current = speech;
            speech.start();
          };
          try { listen(); } catch { recognition.current = null; setPreviewState("unavailable"); }
        }
      })
      .catch(() => {
        // An auto-flow task has no record button to fall back on, so a refused or unavailable
        // microphone must leave the prompt audio able to arm the recorder again.
        autoStartedRef.current = false;
        toast.error("Microphone permission is required. Check your browser permissions and try again.");
        // Timed mock: without a microphone nothing can be recorded, so the answer time ends now.
        if (token === startTokenRef.current) endMockAnswerWindowNow();
      });
  }

  // Timed mock only: closes this question's answer window at once (recording could not start). The
  // timed-mock effect then finishes the question as unanswered. Never reopens a window.
  function endMockAnswerWindowNow() {
    if (!mockTimed || !question?._id) return;
    if (!readQuestionTimer(testSessionId, question._id).answerEndsAt) {
      writeQuestionTimer(testSessionId, question._id, { answerEndsAt: Date.now() });
    }
  }

  // Always the current render's start(), for the preparation countdown below.
  startRef.current = start;

  // Ends a preparation countdown, if one is running. Safe to call at any time.
  function endPreparation() {
    clearInterval(prepTimerRef.current);
    prepTimerRef.current = null;
    setPrepRemaining(null);
  }

  // Read Aloud / Describe Image practice: the preparation countdown. Started once per question
  // (and again after Re-do), counted against a deadline so a throttled background tab cannot make
  // it drift, and cleared on unmount — so moving to another question, or React's development
  // double-run of effects, can never leave a countdown behind or start recording twice. At zero it
  // clears itself BEFORE starting the recording, so the start happens exactly once.
  useEffect(() => {
    if (!prepTiming || !question?._id) return undefined;
    const deadline = Date.now() + prepTiming.prepSeconds * 1000;
    setPrepRemaining(prepTiming.prepSeconds);
    const id = setInterval(() => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      if (left > 0) { setPrepRemaining(left); return; }
      clearInterval(id);
      if (prepTimerRef.current === id) prepTimerRef.current = null;
      setPrepRemaining(null);
      if (aliveRef.current) startRef.current?.();
    }, 250);
    prepTimerRef.current = id;
    return () => {
      clearInterval(id);
      if (prepTimerRef.current === id) prepTimerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per question and per Re-do
  }, [question?._id, prepTiming?.prepSeconds, prepCycle]);

  // Start Recording pressed while preparing: preparation ends now and recording starts.
  function startClicked() {
    endPreparation();
    start();
  }

  // ---- Timed mock (PTE Core Mock Test) ---------------------------------------------------------
  //
  // One loop per question reads the stored deadlines (mockTimers.js) and moves the question along:
  //   listen  - a question with prompt audio waits for it to finish (promptAudioDone below);
  //   prep    - 30 seconds, counted from when the audio finished or the question first appeared;
  //   record  - recording starts by itself, once; its 30 seconds count from when it actually starts;
  //   done    - recording stops and the answer is submitted by itself, or, if nothing was recorded,
  //             the question is left unanswered. Either way the mock is told (onTimedComplete).
  // The loop is cleared on unmount, so no timer outlives its question, and every step is guarded so
  // it happens at most once. A refresh re-reads the same deadlines and carries on from there.

  // The question's time is over: deal with it exactly once. Always the current render's copy.
  function finishMockAnswer() {
    if (mockFinishedRef.current || result) return;
    mockFinishedRef.current = true;
    setMockPhase("done");
    // Until the submit below has run its course, Next stays disabled.
    beginMockFinishing();
    if (recorder.current) {
      // Stopping finalizes the recording (onstop); it is then submitted — the same path as Next.
      stopAndCollect().then((take) => {
        if (take) { submit(take); return; }
        // Not finalized in time: Next becomes available, to submit it once it arrives.
        endMockFinishing();
        setProblem("Your recording is still being finalized. Press Next in a moment to submit it.");
      });
      return;
    }
    if (blob) {
      submit();
      return;
    }
    // Nothing was recorded. Abandon any start still waiting on the microphone.
    startTokenRef.current += 1;
    leaveMockUnanswered("No answer was recorded for this question, so it was left unanswered.");
  }
  finishMockRef.current = finishMockAnswer;

  function beginMockFinishing() {
    mockFinishingRef.current = true;
    setMockFinishing(true);
  }
  function endMockFinishing() {
    if (!mockFinishingRef.current) return;
    mockFinishingRef.current = false;
    setMockFinishing(false);
  }

  // Stops the recorder and resolves with the recording once onstop has finalized it, or null if
  // nothing is recording or it is not finalized within a few seconds (then the recording, if it
  // arrives later, is still kept on screen and can be submitted again).
  function stopAndCollect() {
    if (!recorder.current) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        if (blobWaiterRef.current === settle) blobWaiterRef.current = null;
        resolve(null);
      }, 5000);
      function settle(finished) {
        clearTimeout(timeout);
        resolve(finished);
      }
      blobWaiterRef.current = settle;
      stop();
    });
  }

  function leaveMockUnanswered(message) {
    endMockFinishing();
    setMockPhase("done");
    setProblem(message);
    toast.error(message);
    onTimedComplete?.(question?._id);
  }

  useEffect(() => {
    if (!mockTimed || !question?._id || existingResult) return undefined;
    const sessionId = testSessionId;
    const questionId = question._id;
    const { beforeAudioSeconds, prepSeconds, afterAudioMs, lockPromptAudio } = mockSpeakingTiming(question.type);
    const first = readQuestionTimer(sessionId, questionId);
    // Without prompt audio, preparation starts the first time the question appears.
    if (!question.audioUrl && !first.prepEndsAt) {
      writeQuestionTimer(sessionId, questionId, { prepEndsAt: Date.now() + (beforeAudioSeconds + prepSeconds) * 1000 });
    }
    // Repeat Sentence: its preparation comes BEFORE the audio, counted from the first appearance.
    if (question.audioUrl && beforeAudioSeconds > 0 && !first.audioStartsAt && !first.prepEndsAt) {
      writeQuestionTimer(sessionId, questionId, { audioStartsAt: Date.now() + beforeAudioSeconds * 1000 });
    }
    const secondsUntil = (deadline) => Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    const promptPlaying = () => {
      const prompt = promptAudioRef.current;
      return Boolean(prompt && !prompt.paused && !prompt.ended);
    };
    function tick() {
      if (!aliveRef.current || mockFinishedRef.current) return;
      let stored = readQuestionTimer(sessionId, questionId);
      const now = Date.now();
      // Repeat Sentence's preparation, before its audio.
      if (!stored.prepEndsAt && stored.audioStartsAt && now < stored.audioStartsAt) {
        setMockPhase("before"); setMockLeft(secondsUntil(stored.audioStartsAt)); return;
      }
      if (!stored.prepEndsAt) { setMockPhase("listen"); setMockLeft(null); return; }
      // A preparation deadline stored under a longer rule (an attempt started under an earlier
      // timing) never runs longer than this task's preparation now.
      const longest = now + prepSeconds * 1000 + afterAudioMs;
      if (stored.prepEndsAt > longest) stored = writeQuestionTimer(sessionId, questionId, { prepEndsAt: longest });
      if (now < stored.prepEndsAt) { setMockPhase("prep"); setMockLeft(secondsUntil(stored.prepEndsAt)); return; }
      if (stored.answerEndsAt && now >= stored.answerEndsAt) { setMockLeft(0); finishMockRef.current?.(); return; }
      if (!mockRecordRequestedRef.current) {
        // The microphone never opens while the question audio is still playing (Repeat Sentence):
        // the recording and the live transcript must hold only the student's own answer.
        if (lockPromptAudio && promptPlaying()) return;
        mockRecordRequestedRef.current = true;
        startRef.current?.();
      }
      setMockPhase("record");
      setMockLeft(stored.answerEndsAt ? secondsUntil(stored.answerEndsAt) : MOCK_SPEAKING_ANSWER_SECONDS);
    }
    tick();
    const id = setInterval(tick, 250);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per question
  }, [mockTimed, question?._id]);

  // The prompt audio finished (or could not play at all): preparation starts now (30 seconds) — or,
  // for Repeat Sentence, whose preparation came before the audio, recording does, after a short
  // pause so speakers or headphones have finished playing it. Only the first time — replaying the
  // audio later never restarts or extends it. Ignored while Repeat Sentence's preparation is still
  // running, and an error reported while the audio is still actually playing is not its end.
  function promptAudioDone(event) {
    if (!mockTimed || !question?._id || result) return;
    const element = event?.currentTarget;
    if (event?.type === "error" && element && !element.paused && !element.ended) return;
    const stored = readQuestionTimer(testSessionId, question._id);
    if (stored.audioStartsAt && Date.now() < stored.audioStartsAt) return;
    if (!stored.prepEndsAt) {
      writeQuestionTimer(testSessionId, question._id, {
        prepEndsAt: Date.now() + mockTiming.prepSeconds * 1000 + mockTiming.afterAudioMs
      });
    }
  }

  // Repeat Sentence: its preparation has ended, so the sentence plays now, by itself (autoPlay only
  // acts while the audio is loading, which is long over). A browser that blocks this leaves the
  // audio's controls showing, and the sentence's end still starts the recording.
  const promptPlayedRef = useRef(false);
  useEffect(() => {
    if (!mockTimed || mockPhase !== "listen" || mockTiming.beforeAudioSeconds <= 0 || promptPlayedRef.current) return;
    const element = promptAudioRef.current;
    if (!element) return;
    promptPlayedRef.current = true;
    // The clip failed to load during the preparation (its error was ignored then, as preparation
    // was still running): there is nothing to play, so the question moves on to recording.
    if (element.error) { promptAudioDone(); return; }
    try {
      const played = element.play?.();
      if (played && typeof played.catch === "function") {
        // Blocked by the browser's autoplay rule: the controls are showing, so the student can
        // start it. Any other failure means it cannot play at all — move on to recording.
        played.catch((err) => { if (err?.name !== "NotAllowedError") promptAudioDone(); });
      }
    } catch { /* the controls are there to start it by hand */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the sentence is due
  }, [mockTimed, mockPhase, mockTiming.beforeAudioSeconds]);

  // Repeat Sentence: the sentence may only play in its own turn. Started any other time (before
  // the preparation is over, or once recording is under way) it is stopped at once, so it can never
  // be captured by the microphone or the live transcript.
  function promptAudioPlayed(event) {
    if (!mockTimed || !mockTiming.lockPromptAudio) return;
    if (mockPhase === "listen") return;
    try { event?.currentTarget?.pause(); } catch { /* already paused */ }
  }

  // The mock's Next button.
  //   - During the prompt audio and preparation: not available (the button is disabled; refused
  //     here too, in case it is pressed anyway).
  //   - While recording: finishes early. The answer window is closed in storage (so a refresh cannot
  //     reopen it), the recorder is stopped, the finalized recording is awaited and submitted
  //     through the same submit() the timer uses. The test moves on only once that submit has
  //     succeeded; an empty or silent take is left unanswered instead of being submitted.
  //   - After the time is over: resends a recording whose submit failed.
  //   - `finishing` (Finish Test): the same, except that during the prompt audio or preparation —
  //     nothing recorded yet — it simply lets the test finish instead of refusing.
  // Guarded by mockFinishedRef and mockFinishingRef, so Next and the timer can never both finish
  // the question, and nothing runs while a finish is still in progress.
  useMockNext(mockTimed ? mockNextRef : null, async ({ finishing = false } = {}) => {
    if (result) return true;
    // Already stopping or submitting: "busy" (Next stays put; Finish Test waits and asks again).
    if (mockFinishingRef.current || busy) return "busy";
    if (mockPhase === "record" && recording && recorder.current && !mockFinishedRef.current) {
      mockFinishedRef.current = true; // the timer loop stands down from here on
      setMockEndedEarly(true);
      beginMockFinishing();
      setMockPhase("done");
      writeQuestionTimer(testSessionId, question._id, { answerEndsAt: Date.now() });
      const take = await stopAndCollect();
      if (!take) {
        endMockFinishing();
        setProblem("Your recording is still being finalized. Press Next in a moment to submit it.");
        return "busy";
      }
      return submit(take);
    }
    // Time over (or finished early) and nothing still in progress: resend a recording whose submit
    // failed, or — when no recording ever arrived — move on with the question unanswered.
    if (mockPhase === "done") return blob ? submit() : true;
    if (finishing) return true;
    toast.error(mockPhase === "listen"
      ? "Listen to the question audio first. Preparation starts when it finishes."
      : "Next becomes available once recording has started.");
    return false;
  });

  // Whether the mock's Next button can be used right now (CoreMock disables it otherwise): while
  // recording is actually running, or once the question's time is over and no finish is still in
  // progress (to resend a failed submit, or to move on when no recording arrived). Never during the
  // prompt audio, preparation, or while the microphone is still starting.
  const mockNextAllowed = !mockTimed || Boolean(result)
    || (!mockFinishing && !busy && (
      (mockPhase === "record" && recording)
      || mockPhase === "done"
    ));
  useEffect(() => {
    if (mockTimed) onMockNextAllowed?.(question?._id, mockNextAllowed);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reported on change only
  }, [mockTimed, question?._id, mockNextAllowed]);

  // The prompt audio finishing is the only thing that starts an auto-flow recording (Repeat
  // Sentence), and — in practice — a Respond to a Situation recording. Fires on the audio's natural
  // end only: pausing, resuming or seeking never ends it. Guarded on every state that means an
  // attempt already happened or is under way, so replaying the audio is just a replay and the
  // recording (with its timer) starts at most once per attempt.
  function promptAudioEnded() {
    if ((!autoFlow && !recordAfterAudio) || autoStartedRef.current) return;
    if (recording || blob || busy || result) return;
    autoStartedRef.current = true;
    settleBeforeStartRef.current = true;
    start();
  }

  // Submitting an auto-flow (or mock one-take) take while it is still being recorded: stop first,
  // then let the effect below send it once the blob exists. Practice's manual tasks are unchanged —
  // their Submit only ever runs against a finished recording.
  function submitClicked() {
    if (submitsWhileRecording && recording) {
      autoSubmitRef.current = true;
      stop();
      return;
    }
    submit();
  }

  // Resolves true once the answer is submitted, false otherwise (callers that ignore it are unchanged).
  // `finalized` is the recording to send when the caller already holds it (the timed mock's early
  // Next, which cannot wait for `blob` state to update); anything else — no argument, or a click
  // event — sends the current `blob`, exactly as before.
  async function submit(finalized) {
    const take = finalized instanceof Blob ? finalized : blob;
    if (!take) {
      endMockFinishing();
      toast.error("Record an answer first.");
      return false;
    }
    // Timed mock: a recording with no bytes at all is not valid audio (the server refuses it), and
    // the question cannot be recorded again, so nothing is submitted and it is left unanswered.
    if (mockTimed && take.size === 0) {
      setBlob(null);
      leaveMockUnanswered("No audio was captured for this question, so it was left unanswered.");
      return true;
    }
    setProblem("");
    // Is there any sound in the recording itself? Only a take that is silent all the way through
    // (muted or wrong microphone) with no browser transcript is held back: it would otherwise be
    // scored 0 for something the student never got the chance to say. Anything audible is sent and
    // the server transcribes it. If the level cannot be measured, the answer is sent.
    setBusy(true);
    if (!transcript.trim()) {
      const peak = await recordedPeakLevel(take);
      if (peak !== null && peak < SILENT_RECORDING_PEAK) {
        setBusy(false);
        const silentMessage = `We couldn't hear any sound in your recording${micLabelRef.current ? ` from "${micLabelRef.current}"` : ""}.`;
        if (mockTimed) {
          // A timed mock question cannot be recorded again: nothing is submitted for it.
          setBlob(null);
          leaveMockUnanswered(`${silentMessage} This question was left unanswered.`);
          return true;
        }
        setProblem(`${silentMessage} Check that this is the microphone you are speaking into and that it isn't muted, then record again.`);
        return false;
      }
    }
    const form = new FormData();
    form.append("audio", take, "speaking.webm");
    form.append("section", "speaking");
    // The practice page passes no `type` prop (Mock passes the question title), so this used to be
    // submitted as the literal string "undefined" for every practice answer. Fall back to the
    // question's own type; a caller that does pass one is unaffected.
    form.append("type", type ?? question?.type);
    form.append("transcript", transcript);
    // The live words are a draft: ask the server to transcribe the recording and score that.
    form.append("serverTranscript", "1");
    form.append("durationSeconds", seconds);
    if (question?._id) form.append("questionId", question._id);
    if (testSessionId) form.append("testSessionId", testSessionId);
    try {
      const data = await api.submit(form);
      setResult(data.submission);
      if (!testSessionId && typeof data.submission?.transcript === "string") setServerText(data.submission.transcript);
      onAnswered?.(data.submission);
      // A mock shows nothing else on submit — no score, no verdict — so without this the only
      // signal is the button quietly disappearing.
      if (testSessionId) toast.success("Question submitted.");
      // Timed mock: the answer is in, so the test moves on to the next question.
      if (mockTimed) onTimedComplete?.(question?._id);
      return true;
    } catch (submitError) {
      toast.error(submitError.message);
      setProblem(mockTimed
        ? `${submitError.message || "Your answer could not be submitted."} Your recording is kept — press Next to send it again.`
        : submitError.message || "Your answer could not be submitted. Please try again.");
      return false;
    } finally {
      setBusy(false);
      // Timed mock: this finish has run its course (succeeded, or failed and can be resent).
      endMockFinishing();
    }
  }

  async function retry() {
    setRetrying(true);
    try {
      setResult((await api.retryEvaluation(result._id)).submission);
    } catch (retryError) {
      toast.error(retryError.message);
    } finally {
      setRetrying(false);
    }
  }

  function resetQuestion() {
    resettingRef.current = true;
    // Re-arm the auto flow: the next play of the prompt audio starts a fresh take, and the take
    // being thrown away must not be submitted on its way out.
    autoStartedRef.current = false;
    autoSubmitRef.current = false;
    // Abandons any start attempt still waiting on a microphone (see startTokenRef).
    startTokenRef.current += 1;
    // A fresh attempt gets a fresh preparation countdown (Read Aloud / Describe Image practice).
    settleBeforeStartRef.current = false;
    endPreparation();
    if (prepTiming) setPrepCycle((cycle) => cycle + 1);
    clearInterval(timer.current);
    timer.current = null;
    if (recorder.current) {
      try {
        if (recorder.current.state !== "inactive") recorder.current.stop();
      } catch {
        /* already stopped */
      }
    }
    recorder.current = null;
    activeStreamRef.current?.getTracks().forEach((track) => track.stop());
    activeStreamRef.current = null;
    stopMeter();
    setProblem("");
    setServerText("");
    setPreviewState("idle");
    const speech = recognition.current;
    recognition.current = null;
    try { speech?.stop(); } catch { /* already stopped */ }
    chunks.current = [];
    elapsed.current = 0;
    setRecording(false);
    setSeconds(0);
    setBlob(null);
    setTranscript("");
    setResult(null);
    setBusy(false);
    setRetrying(false);
    setShowAnswer(false);
    setMicName("");
    // Allow a future recording's onstop/onresult to set blob/transcript normally again.
    setTimeout(() => {
      resettingRef.current = false;
    }, 0);
  }

  async function toggleTranscript() {
    if (showTranscript) { setShowTranscript(false); return; }
    if (referenceText) { setShowTranscript(true); return; }
    setTranscriptLoading(true);
    try {
      const data = await api.questionTranscript(question._id);
      setReferenceText(data.transcript);
      setShowTranscript(true);
    } catch (transcriptError) {
      toast.error(transcriptError.message || "Could not load the transcript.");
    } finally {
      setTranscriptLoading(false);
    }
  }

  const preparing = prepRemaining !== null && !recording && !blob && !result;
  // Read Aloud / Describe Image practice show two separate countdowns in two places: preparation
  // at the top beside the question, answer time in the recording section below (answerLabel).
  // Every other task keeps its existing single elapsed / limit display at the top.
  const answerRemaining = Math.max(0, limit - seconds);
  const answerLabel = `Answer time ${formatMMSS((recording || blob || result ? answerRemaining : limit) * 1000)}`;
  const durationLabel = mockTimed
    ? (mockPhase === "before" ? `Preparation ${formatMMSS((mockLeft ?? mockTiming.beforeAudioSeconds) * 1000)}`
      : mockPhase === "listen" ? (mockTiming.beforeAudioSeconds > 0 ? "Listen to the audio" : "Preparation starts after the audio")
      // Repeat Sentence has no preparation after its audio — only the moment before recording opens.
      : mockPhase === "prep" ? (mockTiming.prepSeconds > 0 || !question?.audioUrl ? `Preparation ${formatMMSS((mockLeft ?? mockTiming.prepSeconds) * 1000)}` : "Recording starts…")
      : mockPhase === "record" ? `Answer time ${formatMMSS((mockLeft ?? MOCK_SPEAKING_ANSWER_SECONDS) * 1000)}`
      : mockPhase === "done" ? (mockEndedEarly && (mockFinishing || busy) ? "Submitting…" : "Time's up")
      : `Preparation ${formatMMSS((mockTiming.beforeAudioSeconds || mockTiming.prepSeconds) * 1000)}`)
    : prepTiming
    ? `Preparation ${formatMMSS((preparing ? prepRemaining : 0) * 1000)}`
    : recording
    ? `${formatMMSS(seconds * 1000)} / ${formatMMSS(limit * 1000)}`
    : `Limit ${formatMMSS(limit * 1000)}`;

  // One source of truth for which of the five states the workspace is in, read in priority
  // order: a scored result wins over everything, then evaluation, then live recording.
  const recordState = result ? "result" : busy ? "evaluating" : recording ? "recording" : blob ? "recorded" : "ready";
  // An auto-flow task has no record button, so what happens next has to be said rather than shown.
  // The READY text keeps its standard wording — the transcript-only disclosure included — and only
  // adds how recording begins.
  let stateNote = RECORD_STATES[recordState].note;
  if (mockTimed && !result && mockPhase === "listen") {
    stateNote = mockTiming.beforeAudioSeconds > 0
      ? `Listen to the sentence. Recording starts automatically as soon as it has finished, and you will then have ${MOCK_SPEAKING_ANSWER_SECONDS} seconds to repeat it.`
      : `Listen to the question audio. Your ${mockTiming.prepSeconds}-second preparation time starts as soon as it finishes.`;
  } else if (mockTimed && !result && mockPhase === "before") {
    stateNote = `Get ready. The sentence plays in ${mockLeft ?? mockTiming.beforeAudioSeconds} second${mockLeft === 1 ? "" : "s"}; recording starts automatically once it has finished, and you will then have ${MOCK_SPEAKING_ANSWER_SECONDS} seconds to repeat it.`;
  } else if (mockTimed && !result && mockPhase === "prep" && mockTiming.prepSeconds === 0 && question?.audioUrl) {
    stateNote = "Recording starts now — repeat the sentence.";
  } else if (mockTimed && !result && mockPhase === "prep") {
    stateNote = `Prepare your answer. Recording starts automatically in ${mockLeft ?? mockTiming.prepSeconds} second${mockLeft === 1 ? "" : "s"}, and you will then have ${MOCK_SPEAKING_ANSWER_SECONDS} seconds to answer.`;
  } else if (mockTimed && !result && mockPhase === "record") {
    stateNote = recording
      ? `Answer now. Recording stops and your answer is submitted automatically after ${MOCK_SPEAKING_ANSWER_SECONDS} seconds, or press Next when you have finished.`
      : "Starting the microphone…";
  } else if (autoFlow && recordState === "ready") {
    stateNote = `${stateNote} Recording starts on its own as soon as the audio has finished playing — there is no button to press.`;
  } else if (oneTake && recordState === "ready") {
    stateNote = `${stateNote} You get one take: once you start recording it cannot be stopped or redone, only submitted.`;
  } else if (oneTake && recordState === "recording") {
    stateNote = `Answer now. Press Submit when you have finished — your answer is submitted automatically after ${limit} seconds.`;
  } else if (autoFlow && recordState === "recording") {
    stateNote = `Repeat the sentence now. Your answer is submitted automatically after ${limit} seconds, or press Submit as soon as you have finished.`;
  } else if (preparing) {
    // Keeps the standard READY wording (the transcript-only disclosure included) and adds the timing.
    stateNote = `${stateNote} Preparation time: recording starts automatically in ${prepRemaining} second${prepRemaining === 1 ? "" : "s"}, and you will then have ${limit} seconds to answer. Press Start Recording to begin now.`;
  } else if (prepTiming && recordState === "recording") {
    stateNote = `Answer now. Recording stops automatically after ${limit} seconds, or press Stop Recording when you have finished.`;
  } else if (recordAfterAudio && recordState === "ready") {
    stateNote = `${stateNote} Recording starts on its own as soon as the question audio has finished playing.`;
  }
  return (
    <div className="task-layout">
      <section className="panel task-main">
        <div className="task-meta">
          {/* The section, matching ReadingTask's and ListeningTask's chips — not `type`, which
              rendered the raw slug ("read-aloud", "describe-image") and is already shown, properly
              capitalised, in the breadcrumb and the task tabs directly above this panel. */}
          <span className="chip">Speaking</span>
          <span
            className={
              mockTimed
                ? ((mockPhase === "prep" || mockPhase === "record") && mockLeft !== null && mockLeft <= 5 ? "speaking-duration-cap low" : "speaking-duration-cap")
                : prepTiming
                ? (preparing && prepRemaining <= 5 ? "speaking-duration-cap low" : "speaking-duration-cap")
                : seconds >= limit
                ? "speaking-duration-cap low"
                : "speaking-duration-cap"
            }
            role={preparing || (mockTimed && (mockPhase === "before" || mockPhase === "prep" || mockPhase === "record")) ? "timer" : undefined}
          >
            <Clock3 size={15} /> {durationLabel}
          </span>
        </div>
        <h2>{question?.title || type}</h2>
        {/* Answer Short Question is audio-only in the real PTE test — reading the question text
            up front would defeat the listening-comprehension point of the task, so unlike every
            other Speaking type, its prompt is withheld here and only revealed (as a transcript)
            together with the answer, via the toggle below. */}
        {question?.type === "answer-short-question" ? (
          !question?.audioUrl && (
            <p className="instruction">
              Your speaking question will load from the practice library.
            </p>
          )
        ) : (
          <p className="instruction">
            {question?.prompt ||
              "Your speaking question will load from the practice library."}
          </p>
        )}
        {/* The text a Read Aloud question asks the student to read, in its own bordered block
            rather than as an instruction line — `prompt` says what to do, `passage` is the
            material, the same split Reading tasks use. Any speaking type may carry one. */}
        {question?.passage && <div className="passage">{question.passage}</div>}
        {question?.imageUrl && (
          question?.type === "describe-image" ? (
            <div className="describe-image-frame">
              <img
                className="describe-image-photo"
                src={mediaUrl(question.imageUrl)}
                alt={question?.title || "Practice question image"}
              />
            </div>
          ) : (
            <img
              src={mediaUrl(question.imageUrl)}
              alt={question?.title || "Practice question image"}
              style={{ maxWidth: "100%", borderRadius: 9, margin: "12px 0" }}
            />
          )
        )}
        {question?.audioUrl && (
          <audio
            ref={promptAudioRef}
            className="audio"
            // Repeat Sentence (timed mock): the controls show only while the sentence is due to
            // play, so it cannot be started during preparation or replayed into the microphone.
            controls={!(mockTimed && mockTiming.lockPromptAudio && mockPhase !== "listen")}
            src={mediaUrl(question.audioUrl)}
            // Timed mock: the prompt plays by itself (the controls stay, in case the browser blocks
            // autoplay), and its end — or a failure to play at all — starts preparation. Repeat
            // Sentence's is started by the effect above, once its preparation is over.
            autoPlay={mockTimed && mockPhase === "listen" && mockTiming.beforeAudioSeconds <= 0}
            onPlay={mockTimed ? promptAudioPlayed : undefined}
            onEnded={mockTimed ? promptAudioDone : autoFlow || recordAfterAudio ? promptAudioEnded : undefined}
            onError={mockTimed ? promptAudioDone : undefined}
          />
        )}
        {question?.type === "repeat-sentence" && !testSessionId && question?._id && (
          <>
            <Button
              variant="tertiary"
              size="sm"
              className="answer-toggle"
              icon={showTranscript ? <EyeOff/> : <Eye/>}
              loading={transcriptLoading}
              loadingLabel="Loading..."
              onClick={toggleTranscript}
            >
              {showTranscript ? "Hide Transcript" : "Transcript"}
            </Button>
            {showTranscript && referenceText && (
              <div className="answer-reveal">
                <b>Transcript</b>
                <p>{referenceText}</p>
              </div>
            )}
          </>
        )}
        {/* The speech lab's state machine. Each state looks different on purpose: a student
            mid-recording, a student waiting on the evaluator and a student who has not started
            are three different situations, and the box used to render the last two identically. */}
        <div className={`record-box is-${recordState}`} data-state={recordState}>
          <div className="record-box__status">
            <span className="stat-label">{RECORD_STATES[recordState].label}</span>
            {/* Read Aloud / Describe Image practice: the answer timer, beside the recording it
                times — separate from the preparation timer at the top. */}
            {prepTiming && (
              <span
                className={recording && answerRemaining <= 5 ? "speaking-duration-cap record-box__answer-timer low" : "speaking-duration-cap record-box__answer-timer"}
                role={recording ? "timer" : undefined}
              >
                <Clock3 size={15} /> {answerLabel}
              </span>
            )}
          </div>

          {recordState === "recording" ? (
            <div className="record-wave" aria-hidden="true">
              {RECORD_WAVE.map((h, i) => (
                <span key={i} className="record-wave__bar" style={{ "--h": `${h}%`, "--i": i }} />
              ))}
            </div>
          ) : (
            <div className={recordState === "evaluating" ? "mic-circle is-working" : "mic-circle"}>
              <Mic size={28} />
            </div>
          )}

          <h3>{RECORD_STATES[recordState].title}</h3>
          <p className="muted" role={problem ? "alert" : undefined}>{problem || stateNote}</p>
          {recordState === "recording" && (
            <div style={{ width: "min(320px, 85%)", margin: "10px auto 0" }}>
              <div role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(micLevel * 100)} style={{ height: 6, borderRadius: 3, background: "rgba(127,127,127,.25)", overflow: "hidden" }}>
                <div style={{ height: "100%", width: `${Math.round(micLevel * 100)}%`, background: "var(--success)", transition: "width 80ms linear" }} />
              </div>
              <p className="muted" style={{ marginTop: 6, fontSize: ".85rem" }}>Microphone level</p>
            </div>
          )}
        </div>
        {(recording || transcript || serverText || blob) && (() => {
          const finalText = serverText || "";
          const shown = finalText || transcript;
          const heading = finalText ? "Final transcript" : recording ? "Live transcript" : "Transcript";
          const previewDown = previewState === "unavailable" || previewState === "no-audio";
          let status;
          if (finalText) status = "Final transcript received from the server.";
          else if (recording && previewState === "unavailable") status = "Live preview is unavailable in this browser. Your recording is still being captured; the final transcript will appear after it is processed.";
          else if (recording && previewState === "no-audio") status = `No sound is reaching the live preview${micName ? ` from "${micName}"` : ""}. If you are wearing earphones, check that the microphone you are speaking into is the one your browser has selected. Your recording is still being captured; the final transcript will appear after it is processed.`;
          else if (recording && !transcript) status = micLevel > 0.05 ? "Listening..." : "Waiting for you to speak...";
          else if (recording) status = "Listening...";
          else if (blob && !result) status = previewDown ? "Recording completed. The transcript will appear after your answer is processed." : "Recording completed.";
          else status = "";
          return (
            <div className="transcript" aria-live="polite">
              <b>{heading}</b>
              {shown ? <p>{shown}</p> : null}
              {status ? <p className="muted" style={{ fontSize: ".85rem" }}>{status}</p> : null}
            </div>
          );
        })()}
        {/* No Save for speaking: a recording is captured in one take, so there is no partial
            answer to come back and adjust. The verdict is still withheld during a mock — the
            score belongs on the results screen once the whole test is finished. */}
        {result ? (
          // Nothing is shown for a submitted mock answer: the inputs are locked, the buttons are
          // gone and the overview square has turned green. The score waits for the results screen.
          testSessionId ? null : <Result result={result} onRetry={retry} retrying={retrying} />
        ) : mockTimed ? (
          // Timed mock: nothing to start, stop or submit by hand — not even a recording whose
          // automatic submit failed: the mock's Next button sends it again (see useMockNext above),
          // and the message above says so.
          null
        ) : (
          <div className="task-actions btn-bar is-end">
            {!testSessionId && (
              <Button
                variant="tertiary"
                icon={<RotateCcw/>}
                onClick={resetQuestion}
                disabled={busy || retrying}
              >
                Re-do
              </Button>
            )}
            {/* The primary tier moves as the task does: recording is the point of the screen
                until a take exists, after which submitting it is. The two are never primary at
                the same time, so there is always exactly one obvious next step. Omitted entirely
                for an auto-flow task, which has nothing for the student to start or stop. */}
            {/* A mock one-take shows it only before the take: no Stop and no re-record after. */}
            {!autoFlow && !(oneTake && (recording || blob)) && (
              <Button
                variant={blob && !recording ? "secondary" : "primary"}
                className={recording ? "btn--record is-recording" : "btn--record"}
                icon={recording ? <Square/> : <Mic/>}
                onClick={recording ? stop : startClicked}
                disabled={busy}
              >
                {recording ? "Stop Recording" : "Start Recording"}
              </Button>
            )}
            {replayUrl && !oneTake && (
              <Button
                variant="tertiary"
                icon={<Play/>}
                onClick={() => replayRef.current?.play()}
                disabled={recording || busy}
              >
                Replay Recording
              </Button>
            )}
            {/* Live during an auto-flow recording as well: it is how a student who has finished
                repeating the sentence sends the answer without waiting out the full limit. */}
            <Button
              variant="primary"
              icon={<Sparkles/>}
              disabled={!blob && !(submitsWhileRecording && recording)}
              loading={busy}
              loadingLabel="Evaluating..."
              onClick={submitClicked}
            >
              Submit for AI Feedback
            </Button>
          </div>
        )}
        {replayUrl && <audio ref={replayRef} src={replayUrl} style={{ display: "none" }} />}
        {/* Standalone practice only — Mock Test's timed, one-attempt-per-question flow is
            untouched (gated on testSessionId, exactly as Mock always passes it and standalone
            practice never does). Shown beside the recording controls while they are still on
            screen, and on its own once a result has replaced them. */}
        {!testSessionId && result && (
          <div className="task-actions">
            <Button
              variant="secondary"
              icon={<RotateCcw/>}
              onClick={resetQuestion}
              disabled={busy || retrying}
            >
              Re-do
            </Button>
          </div>
        )}
        {(question?.type === "describe-image" || question?.type === "respond-to-situation" || question?.type === "answer-short-question" || question?.type === "read-aloud") && (
          question?.answer ? (
            <>
              <Button
                variant="tertiary"
                size="sm"
                className="answer-toggle"
                icon={showAnswer ? <EyeOff/> : <Eye/>}
                onClick={() => setShowAnswer((value) => !value)}
              >
                {showAnswer ? "Hide Answer" : "Show Answer"}
              </Button>
              {showAnswer && (
                <div className="answer-reveal">
                  {question?.type === "answer-short-question" ? (
                    <>
                      <b>Transcript</b>
                      <p>{question.prompt}</p>
                      <b>Answer</b>
                      <p>{question.answer}</p>
                    </>
                  ) : (
                    <>
                      <b>Model Answer</b>
                      <p>{question.answer}</p>
                    </>
                  )}
                </div>
              )}
            </>
          ) : (
            // Some Describe Image questions predate this feature and were never given a stored
            // model answer — an honest note instead of a silently-missing button, so this reads
            // as "no answer for this one" rather than "the feature is broken".
            <p className="muted answer-toggle">No model answer available for this question yet.</p>
          )
        )}
        {/* Every Speaking task, practice only: the student's own recorded attempts at this question,
            with Share. Refetched when a new answer comes back, and when its score changes (a
            retried evaluation keeps the same answer), so the list never shows a stale score. */}
        {question?._id && !testSessionId && (
          <MyRecordings question={question} refreshKey={`${result?._id || ""}:${result?.evaluationStatus || ""}`} />
        )}
      </section>
      <TaskTips type={question?.type} section="speaking" note={AI_SCORING_NOTE}/>
    </div>
  );
}

export { Speaking };
