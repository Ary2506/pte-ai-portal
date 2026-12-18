import express from "express";
import mongoose from "mongoose";
import multer from "multer";
import crypto from "crypto";
import path from "path";
import fs from "fs";
import rateLimit from "express-rate-limit";
import Submission from "../models/Submission.js";
import Question from "../models/Question.js";
import TestSession from "../models/TestSession.js";
import ShareLink from "../models/ShareLink.js";
import { requireAuth, requireActiveSubscription, sectionDenial } from "../middleware/auth.js";
import { expireIfNeeded } from "./testSessions.js";
import { isLivePteCoreAttempt, withoutMarking } from "../mockReview.js";
import { evaluateAnswer } from "../scoring/index.js";
import { evaluateSubjective } from "../services/ai/index.js";
import { asyncRoute } from "../utils/asyncRoute.js";
import { recordLearningActivity } from "../utils/streak.js";
import { putRecording, signedRecordingUrl, isRemoteStorage, localRecordingPath, getObject } from "../storage.js";
import { transcribeAudio, transcriptionEnabled, transcriptionFailureMessage } from "../services/transcription.js";
import { isRecordingRetained, recordingAvailableUntil, recordingCutoff, recordingRetentionDays } from "../recordingRetention.js";

const router = express.Router();
// Recordings go to object storage (see ../storage.js), not to this process's filesystem.

// The most any single task is worth: the PTE scale an AI-evaluated task is scored on. No
// objective task's answer key comes close.
const MAX_TASK_SCORE = 90;
const MAX_TEXT_LENGTH = 6000;
// Per-task caps, counted WITHOUT whitespace — the same rule the editor applies (see
// client/src/practice/answerLimits.js). The client blocks typing past these; this is what makes
// them real, since a request can be sent without the client.
const TASK_CHAR_LIMITS = {
  swt: 500, essay: 1500, "write-email": 1000,
  "summarize-spoken-text": 400, "write-dictation": 100
};
const countCharacters = (text) => String(text || "").replace(/\s/g, "").length;
const MAX_AUDIO_BYTES = 15 * 1024 * 1024;

// Browser-supplied Content-Type is a first filter only — never trusted alone (see the magic-byte
// check below, which verifies the file's actual binary header after upload).
// Exported so the admin media-upload route (adminMedia.js) reuses the exact same allow-list
// rather than maintaining a second, potentially-drifting one.
export const ALLOWED_AUDIO_MIME = new Set([
  "audio/webm", "audio/ogg", "audio/wav", "audio/x-wav", "audio/wave",
  "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/aac"
]);

// The stored object keeps a real extension so it is recognisable in the bucket and downloads
// with a sensible filename. Derived from the verified mimetype, never from the client's filename.
const AUDIO_EXTENSIONS = {
  "audio/webm": ".webm", "audio/ogg": ".ogg",
  "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/wave": ".wav",
  "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/x-m4a": ".m4a", "audio/aac": ".aac"
};
/**
 * The media type without its parameters, lowercased.
 *
 * A Content-Type legitimately carries parameters, and browsers do send them: MediaRecorder reports
 * "audio/webm;codecs=opus" in Chrome and "audio/mp4;codecs=..." in Safari. Matching the raw string
 * against the allow-list rejects both, so anything comparing a media type has to compare the base.
 */
export const baseMime = value => String(value || "").split(";")[0].trim().toLowerCase();

export const isAllowedAudioMime = value => ALLOWED_AUDIO_MIME.has(baseMime(value));

const extensionFor = mimetype => AUDIO_EXTENSIONS[baseMime(mimetype)] || ".webm";

// The file is held in memory and forwarded to object storage, so nothing is ever written to the
// local filesystem. The 15 MB cap below is what keeps that safe.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_AUDIO_BYTES },
  fileFilter: (req, file, cb) => {
    if (!isAllowedAudioMime(file.mimetype)) return cb(new Error("UNSUPPORTED_AUDIO_TYPE"));
    cb(null, true);
  }
});

function uploadAudio(req, res, next) {
  upload.single("audio")(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({ message: "Audio file is too large (max 15MB).", code: "AUDIO_TOO_LARGE" });
    }
    if (err.message === "UNSUPPORTED_AUDIO_TYPE") {
      return res.status(400).json({ message: "Unsupported audio format.", code: "UNSUPPORTED_AUDIO_TYPE" });
    }
    return res.status(400).json({ message: "Audio upload failed.", code: "AUDIO_UPLOAD_ERROR" });
  });
}

// Known container/file signatures for the formats MediaRecorder actually produces across
// browsers (webm/opus in Chrome, ogg/opus in Firefox, mp4/aac in Safari), plus wav/mp3 for
// completeness. The browser-reported MIME type alone is not proof of file content.
const AUDIO_SIGNATURES = [
  { bytes: [0x1a, 0x45, 0xdf, 0xa3] }, // webm/mkv (EBML header)
  { bytes: [0x4f, 0x67, 0x67, 0x53] }, // "OggS"
  { bytes: [0x52, 0x49, 0x46, 0x46] }, // "RIFF" (wav)
  { bytes: [0x49, 0x44, 0x33] }, // "ID3" (mp3)
  { bytes: [0xff, 0xfb] }, // raw mp3 frame sync
  { offset: 4, bytes: [0x66, 0x74, 0x79, 0x70] } // "ftyp" (mp4/m4a)
];

// Works on the leading bytes, wherever they came from. Student recordings arrive as a buffer in
// memory now; admin-authored media is still written to disk first and uses the wrapper below.
export function hasValidAudioSignature(head) {
  if (!head || head.length < 4) return false;
  return AUDIO_SIGNATURES.some(sig => {
    const offset = sig.offset || 0;
    return sig.bytes.every((b, i) => head[offset + i] === b);
  });
}

// Path variant for adminMedia.js, which writes to disk first. Reads twelve bytes rather than
// pulling a 15 MB file into memory to inspect its header.
export function fileHasValidAudioSignature(filePath) {
  const buf = Buffer.alloc(12);
  const fd = fs.openSync(filePath, "r");
  const bytesRead = fs.readSync(fd, buf, 0, 12, 0);
  fs.closeSync(fd);
  return hasValidAudioSignature(buf.subarray(0, bytesRead));
}

// Rejects submissions that would spend AI credits on an oversized or empty payload before any
// evaluation is attempted.
const submissionLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many submissions in a short time. Please slow down.", code: "RATE_LIMITED" }
});
const retryLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many retry attempts. Please wait a moment.", code: "RATE_LIMITED" }
});

const MONGO_OBJECT_ID = /^[a-fA-F0-9]{24}$/;
function mongoIdOrNull(value) {
  const id = value == null ? "" : String(value);
  return MONGO_OBJECT_ID.test(id) ? id : null;
}

// If the submission is linked to a real Question, the question's own evaluationType decides
// objective vs subjective scoring. Only a submission with no linked question (legacy/freeform)
// falls back to a purely subjective AI/heuristic read — there is no correct answer on file to
// grade it against objectively.
async function evaluateSubmission(question, { section, type, answer, transcript, durationSeconds }) {
  const text = transcript || (typeof answer === "string" ? answer : "");
  if (question) return evaluateAnswer(question, { answer, text, durationSeconds });
  const ai = await evaluateSubjective({ type, text, durationSeconds });
  return {
    score: ai.score,
    maxScore: ai.maxScore,
    evaluationType: "subjective",
    evaluationStatus: ai.evaluationStatus,
    scoringMethod: ai.scoringMethod,
    feedback: {
      strengths: ai.strengths, improvements: ai.improvements, overall: ai.overall, note: ai.note, scoringMethod: ai.scoringMethod,
      criteria: ai.criteria ?? null, mistakes: ai.mistakes ?? []
    }
  };
}

// A stored recording key ends in the extension derived from its verified type when it was saved.
const KEY_MIME = { ".webm": "audio/webm", ".ogg": "audio/ogg", ".wav": "audio/wav", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac" };
const mimetypeForKey = (key) => KEY_MIME[path.extname(String(key)).toLowerCase()] || "audio/webm";

// The result stored when the recording could not be transcribed. FAILED, not COMPLETED: no score
// was ever calculated, so none is claimed, and the existing retry flow applies.
function transcriptionFailedEvaluation(error) {
  return {
    score: 0,
    maxScore: MAX_TASK_SCORE,
    evaluationStatus: "FAILED",
    scoringMethod: null,
    feedback: {
      strengths: [], improvements: [], overall: transcriptionFailureMessage(error), note: null, scoringMethod: null,
      criteria: null, mistakes: []
    }
  };
}

router.post("/", requireAuth, requireActiveSubscription, submissionLimiter, uploadAudio, async (req, res) => {
  try {
    // Only these named fields are ever read from the request body — a client cannot influence
    // score, scoringMethod, evaluationStatus, or feedback no matter what it sends; those are
    // always computed below, server-side.
    const { section, type, answer, transcript, durationSeconds } = req.body;
    if (!section || !type) return res.status(400).json({ message: "Section and type are required", code: "VALIDATION_ERROR" });

    const rawQuestionId = req.body.questionId;
    const rawSessionId = req.body.testSessionId;
    const questionId = mongoIdOrNull(rawQuestionId);
    const testSessionId = mongoIdOrNull(rawSessionId);
    // Bundled listening content uses short string ids. findById() would CastError those.
    // Mock sessions always send real ObjectIds — a malformed id there is still invalid.
    if (rawSessionId && !testSessionId) {
      return res.status(400).json({ message: "Invalid identifier in request", code: "VALIDATION_ERROR" });
    }
    if (rawQuestionId && !questionId && testSessionId) {
      return res.status(400).json({ message: "Invalid identifier in request", code: "VALIDATION_ERROR" });
    }

    let question = null;
    if (questionId) {
      question = await Question.findById(questionId);
      if (!question) return res.status(404).json({ message: "Question not found", code: "NOT_FOUND" });
    }

    // Lets a submission for bundled, non-DB content (e.g. Listening's local JSON, whose ids like
    // "3942" are not Mongo ObjectIds) be matched back by /submissions/history for progress
    // tracking, the same way `question` does for a real DB question. Only ever stored — never
    // used to skip real scoring — when there is no real `question` and no `testSession`, so a
    // request that also resolves a real question (or belongs to a Mock Test) is completely
    // unaffected by anything below.
    const rawLocalQuestionId = req.body.localQuestionId;
    const localQuestionId =
      typeof rawLocalQuestionId === "string" && rawLocalQuestionId.trim() && rawLocalQuestionId.length <= 64
        ? rawLocalQuestionId.trim()
        : null;

    // A pre-scored result for that same local content, computed client-side because the server
    // has no answer key for it at all (the bundled JSON never reaches the server). This is only
    // ever trusted for the exact same case as above — no real `question`, no `testSession` — so
    // it can never be used to override a real DB question's or a Mock Test's server-computed
    // score. The client already shows this exact result to the student instantly; storing it is
    // just making that already-trusted number durable, not a new trust boundary.
    let trustedLocalResult = null;
    if (req.body.localResult) {
      try {
        const candidate = JSON.parse(req.body.localResult);
        if (
          candidate && typeof candidate === "object" &&
          Number.isFinite(candidate.score) && candidate.score >= 0 &&
          Number.isFinite(candidate.maxScore) && candidate.maxScore > 0 &&
          // A score cannot beat its own maximum, and the maximum cannot exceed the highest any
          // task is worth. Without these two, a crafted localResult stored 100/90 verbatim —
          // which then reads as 111% everywhere a percentage is derived from it. The model
          // clamps as a backstop; rejecting here keeps a nonsense payload out of the row
          // entirely rather than silently rewriting it into something the client never sent.
          candidate.score <= candidate.maxScore &&
          candidate.maxScore <= MAX_TASK_SCORE &&
          candidate.feedback && typeof candidate.feedback === "object"
        ) {
          trustedLocalResult = { score: candidate.score, maxScore: candidate.maxScore, feedback: candidate.feedback };
        }
      } catch {
        // Malformed JSON is treated the same as no localResult at all — falls through to the
        // normal evaluation path below, which will score it as best it can (or return 0 for an
        // unrecognized local type), never a 500.
      }
    }

    let testSession = null;
    if (testSessionId) {
      testSession = await TestSession.findById(testSessionId);
      if (!testSession || String(testSession.user) !== String(req.user._id)) {
        return res.status(403).json({ message: "You can only submit to your own test session", code: "FORBIDDEN" });
      }
      // A mock-test submission always references one of the real questions the session issued —
      // every legitimate caller (Mock's SpeakingTask/WritingTask/ReadingTask/ListeningTask) always
      // has a real question._id in hand and sends it. Without this, the belongs-check and the
      // duplicate-submission guard just below both only run `if (question)` — omitting questionId
      // would skip both entirely, letting a student attach an arbitrary number of freeform,
      // AI/heuristic-scored "submissions" (any section/type string) to their own in-progress
      // session, each one counted into that section's total at /complete. Rejecting here closes
      // that gap without affecting any real client flow. Checked after the ownership lookup so an
      // attacker probing someone else's session still gets 403 FORBIDDEN, not a 400 that would
      // leak "this session exists" information via a different status code.
      if (!question) {
        return res.status(400).json({ message: "A test session submission must reference a real question.", code: "VALIDATION_ERROR" });
      }
      await expireIfNeeded(testSession);
      if (testSession.status === "EXPIRED") {
        return res.status(409).json({ message: "Your allotted test time has ended. This test can no longer accept answers.", code: "TEST_SESSION_EXPIRED" });
      }
      if (testSession.status !== "IN_PROGRESS") {
        return res.status(409).json({ message: "This test has already been completed and cannot accept more answers", code: "SESSION_ALREADY_COMPLETED" });
      }
      // A session created before Phase 7 has no recorded question set — it keeps behaving
      // exactly as it did before this check existed, rather than locking the student out of an
      // attempt that was legitimately already in progress.
      if (testSession.questionIds?.length) {
        const belongs = testSession.questionIds.some(id => String(id) === String(question._id));
        if (!belongs) {
          return res.status(403).json({ message: "This question is not part of your current test session.", code: "QUESTION_NOT_IN_SESSION" });
        }
      }
      const existing = await Submission.findOne({ testSession: testSession._id, question: question._id });
      if (existing) {
        return res.status(409).json({ message: "You have already answered this question in this test attempt.", code: "DUPLICATE_SUBMISSION" });
      }
    }

    // Section access, checked before anything is uploaded or scored. The section is the
    // question's own whenever there is one; the request's `section` field is only relied on for
    // content with no question record. A mock answer is exempt: a mock can only be started with
    // every section active (routes/testSessions.js), so a section lapsing partway through the
    // paper must not lock the student out of the attempt they are sitting.
    if (!testSession) {
      const denied = sectionDenial(req.user, question?.section || section);
      if (denied) return res.status(403).json(denied);
    }

    const parsedAnswer = answer ? JSON.parse(answer) : undefined;
    const answerText = typeof parsedAnswer === "string" ? parsedAnswer : "";
    const responseText = transcript || answerText;
    // Checked independently, not just the transcript-prioritized text used for evaluation —
    // otherwise a short transcript paired with a huge `answer` field would slip past this check
    // even though the oversized text still gets stored.
    if ((transcript && transcript.length > MAX_TEXT_LENGTH) || (answerText && answerText.length > MAX_TEXT_LENGTH)) {
      return res.status(400).json({ message: `Response is too long (max ${MAX_TEXT_LENGTH} characters).`, code: "ANSWER_TOO_LONG" });
    }
    if (section === "writing" && !responseText.trim()) {
      return res.status(400).json({ message: "Write a response before submitting.", code: "EMPTY_ANSWER" });
    }

    // The editor blocks typing past these, but a request can be made without the editor.
    const taskCharLimit = TASK_CHAR_LIMITS[type];
    if (taskCharLimit && countCharacters(responseText) > taskCharLimit) {
      return res.status(400).json({
        message: `Response is too long (max ${taskCharLimit} characters, not counting spaces).`,
        code: "ANSWER_TOO_LONG"
      });
    }

    if (req.file && !hasValidAudioSignature(req.file.buffer)) {
      return res.status(400).json({ message: "The uploaded file does not look like a valid audio recording.", code: "INVALID_AUDIO_SIGNATURE" });
    }

    // Stored BEFORE the submission row is created, so a failed upload leaves nothing behind
    // rather than a submission pointing at audio that was never saved. The key is namespaced by
    // user and carries a random component, so one student can never guess another's.
    let audioKey;
    if (req.file) {
      audioKey = `recordings/${req.user._id}/${Date.now()}-${crypto.randomUUID()}${extensionFor(req.file.mimetype)}`;
      try {
        await putRecording(audioKey, req.file.buffer, req.file.mimetype);
      } catch (err) {
        console.error("recording upload failed:", err?.message || err);
        return res.status(503).json({
          message: "Your recording could not be saved. Please try submitting again.",
          code: "RECORDING_UPLOAD_FAILED"
        });
      }
    }

    // A speaking answer is scored from a transcript, which normally comes from the student's
    // browser. When it arrives empty although a recording was uploaded, the browser's recognizer
    // produced nothing -- not necessarily that the student said nothing -- so the recording is
    // transcribed here instead. Silence (the recording holds no speech) is told apart from the
    // system failing, which must never become a score. A transcript the browser did supply is used
    // as it always was; nothing about those answers changes.
    let spokenText = transcript;
    let transcriptionFailure = null;
    // The student's screen shows the browser's live preview while they speak and marks it with
    // serverTranscript=1: that preview is only a draft, so the recording is transcribed here and
    // that text is what is scored. If the service fails, the preview words are still real words the
    // student spoke, so they are used rather than failing an answer that has a transcript.
    const browserText = String(transcript || "").trim();
    const wantsServerText = req.body?.serverTranscript === "1";
    if (section === "speaking" && req.file && (!browserText || wantsServerText) && transcriptionEnabled()) {
      try {
        spokenText = (await transcribeAudio({ buffer: req.file.buffer, mimetype: req.file.mimetype })).text;
      } catch (error) {
        if (browserText) {
          console.error("speech transcription failed, using the browser transcript:", error?.message || error);
        } else {
          transcriptionFailure = error;
          console.error("speech transcription failed:", error?.message || error);
        }
      }
    }

    const isSubjective = question ? question.evaluationType === "subjective" : true;
    // See the localQuestionId/trustedLocalResult comments above — both are only ever honored
    // when there is no real question and no test session.
    const useTrustedLocalResult = !question && !testSession && localQuestionId && trustedLocalResult;

    // Objective scoring is instant and deterministic — a single write is enough. Subjective
    // (AI/heuristic) scoring gets a real PENDING row first, so a mid-request crash leaves an
    // honest PENDING record rather than silently losing the attempt.
    const base = {
      user: req.user._id,
      question: question?._id,
      localQuestionId: question ? null : localQuestionId,
      testSession: testSession?._id || null,
      section, type,
      answer: parsedAnswer,
      transcript: spokenText,
      durationSeconds: Number(durationSeconds || 0),
      audioPath: audioKey
    };

    let submission;
    if (useTrustedLocalResult) {
      submission = await Submission.create({
        ...base,
        score: trustedLocalResult.score,
        maxScore: trustedLocalResult.maxScore,
        evaluationType: "objective",
        evaluationStatus: "COMPLETED",
        scoringMethod: null,
        feedback: trustedLocalResult.feedback
      });
    } else if (isSubjective) {
      submission = await Submission.create({ ...base, score: 0, maxScore: 90, evaluationType: "subjective", evaluationStatus: "PENDING", scoringMethod: null, feedback: null });
      submission.evaluationStatus = "PROCESSING";
      await submission.save();

      // If transcribing the recording failed, nothing was evaluated: it is stored as FAILED (which
      // the student can retry) instead of being scored 0 for words they may well have spoken.
      const evaluation = transcriptionFailure
        ? transcriptionFailedEvaluation(transcriptionFailure)
        : await evaluateSubmission(question, { section, type, answer: parsedAnswer, transcript: spokenText, durationSeconds: Number(durationSeconds || 0) });
      submission.score = evaluation.score;
      submission.maxScore = evaluation.maxScore;
      submission.evaluationStatus = evaluation.evaluationStatus;
      submission.scoringMethod = evaluation.scoringMethod || null;
      submission.feedback = evaluation.feedback;
      await submission.save();
    } else {
      const evaluation = await evaluateSubmission(question, { section, type, answer: parsedAnswer, transcript, durationSeconds: Number(durationSeconds || 0) });
      if (evaluation.invalid) {
        return res.status(400).json({ message: "Submitted answer was not in a valid format for this question.", code: "INVALID_ANSWER_FORMAT" });
      }
      submission = await Submission.create({
        ...base,
        score: evaluation.score,
        maxScore: evaluation.maxScore,
        evaluationType: evaluation.evaluationType,
        evaluationStatus: evaluation.evaluationStatus,
        scoringMethod: evaluation.scoringMethod || null,
        feedback: evaluation.feedback
      });
    }

    if (testSession) {
      testSession.answeredQuestions += 1;
      await testSession.save();
    }

    // A successfully-created submission is "completing a practice/question attempt" (Phase 16,
    // Part A1, item 1) regardless of whether the answer was right or an AI evaluation later
    // failed — the learning attempt itself happened. Never reached by a 400/403/404/409 above
    // (no Submission was created), so a failed or duplicate request never earns streak credit.
    // Swallowed like every other non-critical side-effect write in this codebase (e.g.
    // LoginAttempt in routes/auth.js) — a transient streak-save failure must never turn an
    // otherwise-successful submission into a 500.
    await recordLearningActivity(req.user).catch(() => {});

    // During a PTE Core mock the answer is stored and scored as always, but its score, feedback and
    // answer key stay on the server until the attempt is completed (mockReview.js).
    res.status(201).json({ submission: isLivePteCoreAttempt(testSession) ? withoutMarking(submission) : submission });
  } catch (e) {
    // This route catches its own errors (rather than using asyncRoute) so it can clean up an
    // uploaded file on failure — but that means these never reached app.js's global handlers.
    // Matching those same conventions here rather than falling through to a generic 500 for
    // what is just bad input or a losing race, not a real server failure.
    if (e.name === "CastError") {
      return res.status(400).json({ message: "Invalid identifier in request", code: "VALIDATION_ERROR" });
    }
    // JSON.parse(answer) above throws this for a malformed (non-JSON) answer value — bad
    // client input, not a server error.
    if (e.name === "SyntaxError") {
      return res.status(400).json({ message: "The submitted answer was not valid JSON.", code: "VALIDATION_ERROR" });
    }
    // E11000 from the unique partial index on (testSession, question) — the findOne pre-check
    // above is only a fast-path convenience; this is what actually stops a concurrent duplicate
    // from ever being written, so a request that loses the race lands here instead of the
    // pre-check. Same response contract as the pre-check's own 409, never the raw Mongo error.
    if (e.code === 11000) {
      return res.status(409).json({ message: "You have already answered this question in this test attempt.", code: "DUPLICATE_SUBMISSION" });
    }
    // Schema validation failing means the request carried a value of the wrong shape -- a string
    // where an array was sent, for instance. That is the client's mistake, and answering 500 both
    // misreports it and buries genuine server faults under ordinary bad input.
    if (e.name === "ValidationError" || e.name === "CastError") {
      return res.status(400).json({ message: "Some fields in the submission are invalid", code: "VALIDATION_ERROR" });
    }
    console.error(e);
    res.status(500).json({ message: "Submission failed" });
  }
});

router.post("/:id/retry-evaluation", requireAuth, requireActiveSubscription, retryLimiter, asyncRoute(async (req, res) => {
  const submission = await Submission.findById(req.params.id);
  if (!submission) return res.status(404).json({ message: "Submission not found", code: "NOT_FOUND" });
  if (String(submission.user) !== String(req.user._id)) {
    return res.status(403).json({ message: "You cannot retry another user's submission", code: "FORBIDDEN" });
  }
  // Cost control: a completed evaluation is never re-run. Only a genuinely FAILED one may retry.
  if (submission.evaluationStatus !== "FAILED") {
    return res.status(409).json({ message: "Only a failed evaluation can be retried", code: "RETRY_NOT_ALLOWED" });
  }
  // A retry runs a new evaluation, so it needs the section to still be open — unless the answer
  // belongs to a mock, which is held to the access it was started with.
  if (!submission.testSession) {
    const denied = sectionDenial(req.user, submission.section);
    if (denied) return res.status(403).json(denied);
  }

  // An answer in a PTE Core mock still being taken: retried as usual, but returned without its
  // marking until the attempt is completed (mockReview.js).
  const liveAttempt = submission.testSession
    ? isLivePteCoreAttempt(await TestSession.findById(submission.testSession).select("testType status").lean())
    : false;
  const shown = () => (liveAttempt ? withoutMarking(submission) : submission);

  const question = submission.question ? await Question.findById(submission.question) : null;
  let text = submission.transcript || (typeof submission.answer === "string" ? submission.answer : "");
  // Same expected-answer pass-through as the initial evaluation (scoring/index.js) — a retry
  // must get the same comparison the first attempt would have, not a weaker one.
  const expectedAnswer = typeof question?.answer === "string" && question.answer.trim() ? question.answer.trim() : null;

  // A speaking answer that failed because its recording could not be transcribed has no text yet.
  // Retrying must transcribe the stored recording again; scoring an empty string would turn a
  // system failure into a zero.
  if (submission.section === "speaking" && !text.trim() && submission.audioPath && transcriptionEnabled()) {
    try {
      const audio = await getObject(submission.audioPath);
      text = (await transcribeAudio({ buffer: audio, mimetype: mimetypeForKey(submission.audioPath) })).text;
      submission.transcript = text;
    } catch (error) {
      console.error("speech transcription retry failed:", error?.message || error);
      const failed = transcriptionFailedEvaluation(error);
      submission.evaluationStatus = failed.evaluationStatus;
      submission.feedback = failed.feedback;
      await submission.save();
      return res.json({ submission: shown() });
    }
  }

  submission.evaluationStatus = "PROCESSING";
  await submission.save();

  // Repeat Sentence is scored by comparing the words with the question's own audio transcript
  // (scoring/repeatSentence.js), exactly as on the first attempt. Without this a retry would send
  // the answer to the general AI evaluator, which has no idea what the sentence was.
  if (question?.type === "repeat-sentence") {
    const evaluation = await evaluateAnswer(question, { answer: submission.answer, text, durationSeconds: submission.durationSeconds });
    submission.evaluationStatus = evaluation.evaluationStatus;
    submission.score = evaluation.score;
    submission.maxScore = evaluation.maxScore;
    submission.scoringMethod = evaluation.scoringMethod || null;
    submission.feedback = evaluation.feedback;
    await submission.save();
    return res.json({ submission: shown() });
  }

  const result = await evaluateSubjective({
    type: submission.type,
    prompt: question?.prompt,
    passage: question?.passage,
    text,
    durationSeconds: submission.durationSeconds,
    expectedAnswer
  });

  submission.evaluationStatus = result.evaluationStatus;
  submission.score = result.score;
  submission.maxScore = result.maxScore;
  submission.scoringMethod = result.scoringMethod;
  submission.feedback = {
    strengths: result.strengths, improvements: result.improvements, overall: result.overall, note: result.note, scoringMethod: result.scoringMethod,
    criteria: result.criteria ?? null, mistakes: result.mistakes ?? [],
    status: result.status ?? null, correctedResponse: result.correctedResponse ?? null,
    expectedAnswerText: expectedAnswer, studentAnswerText: text?.trim() || null
  };
  await submission.save();

  res.json({ submission: shown() });
}));

// Past the retention period the file has been (or is about to be) deleted from storage, so there is
// nothing to sign or send. 410 rather than 404: the recording existed and is gone for good.
const recordingExpired = (res) => res.status(410).json({ message: "This recording has expired and is no longer stored.", code: "RECORDING_EXPIRED" });

router.get("/:id/audio", requireAuth, asyncRoute(async (req, res) => {
  const submission = await Submission.findById(req.params.id);
  if (!submission || !submission.audioPath) return res.status(404).json({ message: "Recording not found", code: "NOT_FOUND" });
  if (String(submission.user) !== String(req.user._id)) {
    return res.status(403).json({ message: "You cannot access another user's recording", code: "FORBIDDEN" });
  }
  if (!isRecordingRetained(submission.createdAt)) return recordingExpired(res);
  // Two cases end up on disk: a development machine with no R2 configured, and a recording
  // written before the move to object storage, which carries a bare filename rather than a key.
  // The second disappears once migrateRecordingsToR2.mjs has run everywhere.
  const onDisk = !isRemoteStorage || !submission.audioPath.includes("/");
  if (onDisk) {
    const filePath = localRecordingPath(submission.audioPath);
    if (fs.existsSync(filePath)) return res.sendFile(filePath);
    return res.status(404).json({ message: "Recording not found", code: "NOT_FOUND" });
  }

  // A short-lived signed URL rather than proxying the bytes: the audio never passes through this
  // server, and the link stops working minutes after it is issued, so it cannot be shared on.
  try {
    const url = await signedRecordingUrl(submission.audioPath);
    return res.redirect(302, url);
  } catch (err) {
    console.error("could not sign recording url:", err?.message || err);
    return res.status(503).json({ message: "Recording is temporarily unavailable.", code: "RECORDING_UNAVAILABLE" });
  }
}));

// Where the owner's player should load their recording from. An <audio> element cannot send the
// Authorization header the route above needs, so: with R2, a short signed URL the element can use
// directly; on local disk, the path of the route above, which the page fetches with the header.
router.get("/:id/audio-url", requireAuth, asyncRoute(async (req, res) => {
  const submission = await Submission.findById(req.params.id).select("user audioPath createdAt");
  if (!submission || !submission.audioPath) return res.status(404).json({ message: "Recording not found", code: "NOT_FOUND" });
  if (String(submission.user) !== String(req.user._id)) {
    return res.status(403).json({ message: "You cannot access another user's recording", code: "FORBIDDEN" });
  }
  if (!isRecordingRetained(submission.createdAt)) return recordingExpired(res);
  if (!isRemoteStorage || !submission.audioPath.includes("/")) {
    return res.json({ path: `/api/submissions/${submission._id}/audio` });
  }
  try {
    return res.json({ url: await signedRecordingUrl(submission.audioPath) });
  } catch (err) {
    console.error("could not sign recording url:", err?.message || err);
    return res.status(503).json({ message: "Recording is temporarily unavailable.", code: "RECORDING_UNAVAILABLE" });
  }
}));

// Everything a history row needs EXCEPT answer/transcript/feedback — those three are the whole
// reason a single row can reach ~8KB (see the size caps in services/ai/validate.js), and the
// practice-history table renders none of them. `question` and `localQuestionId` stay: they are
// what a row is matched back to its question by.
// durationSeconds is included deliberately: it is a single number, it is what the history table's
// Duration column reads, and leaving it out meant that column could only ever render a dash.
// audioPath is read only to report `hasAudio` and is removed before the response (see below).
const HISTORY_SUMMARY_FIELDS =
  "type section evaluationType evaluationStatus score maxScore durationSeconds createdAt question localQuestionId audioPath";

router.get("/history", requireAuth, requireActiveSubscription, asyncRoute(async (req, res) => {
  // Coerced to strings before they reach the query. Express's default 'extended' query parser
  // turns ?section[$ne]=x into an object, which would otherwise pass straight through into the
  // filter as a Mongo operator.
  const section = typeof req.query.section === "string" ? req.query.section : null;
  const type = typeof req.query.type === "string" ? req.query.type : null;

  const filter = { user: req.user._id, testSession: null };
  if (section) filter.section = section;
  if (type) filter.type = type;
  // One question's attempts (Read Aloud's own-recordings list). Still scoped to this user above.
  if (typeof req.query.question === "string") {
    if (!mongoose.isValidObjectId(req.query.question)) {
      return res.status(400).json({ message: "Invalid identifier in request", code: "VALIDATION_ERROR" });
    }
    filter.question = req.query.question;
  }
  // Only attempts whose recording is still kept (the recordings lists). Applied to the count as
  // well, so pages and "more" links reflect what can actually be played.
  if (req.query.withAudio === "1") {
    filter.audioPath = { $nin: [null, ""] };
    const cutoff = recordingCutoff();
    if (cutoff) filter.createdAt = { $gt: cutoff };
  }

  // Both default to the original behaviour — the newest 50 rows — so Practice.jsx, which needs
  // every attempt for one task to build its done/undone map rather than a page of them, keeps
  // working unchanged by simply not sending either param.
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  const page = Math.max(1, Number(req.query.page) || 1);

  const query = Submission.find(filter)
    .sort({ createdAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit)
    .populate("question", "title type section");

  // Opt-in, and deliberately NOT the default: Practice.jsx feeds these same rows to its task
  // components as `existingResult`, which restore a previous answer and its AI feedback from
  // exactly the fields this drops (see Writing.jsx's transcript/answer reads). Only a caller
  // that renders a list and never reopens an attempt can ask for the trimmed shape.
  if (req.query.summary === "1") query.select(HISTORY_SUMMARY_FIELDS);

  // Safe to go through .lean(): these rows are serialized straight to JSON and nothing calls a
  // document method or .save() on them. Populated `question` stays a plain object, so a caller
  // reading `submission.question?._id` is unaffected.
  // countDocuments uses the same filter, so a section-filtered page reports that section's own
  // total rather than the student's overall attempt count.
  let [submissions, total] = await Promise.all([query.lean(), Submission.countDocuments(filter)]);

  // The summary list also says which answers can be shared and which already are (Share Answer,
  // routes/shareLinks.js): whether a recording exists, never where it is stored.
  if (req.query.summary === "1") {
    const liveShares = await ShareLink.find({
      submission: { $in: submissions.map((s) => s._id) }, status: "ACTIVE", expiresAt: { $gt: new Date() }
    }).select("submission expiresAt").lean();
    const shareBySubmission = new Map(liveShares.map((s) => [String(s.submission), { expiresAt: s.expiresAt }]));
    // hasAudio is false once the recording is past retention, so nothing offers a player or a
    // Share for a file that is gone; a live share keeps its own copy and is still reported.
    submissions = submissions.map(({ audioPath, ...row }) => ({
      ...row,
      hasAudio: Boolean(audioPath) && isRecordingRetained(row.createdAt),
      audioAvailableUntil: audioPath ? recordingAvailableUntil(row.createdAt) : null,
      share: shareBySubmission.get(String(row._id)) || null
    }));
  }
  res.json({
    submissions,
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    recordingRetentionDays: recordingRetentionDays()
  });
}));

export default router;
