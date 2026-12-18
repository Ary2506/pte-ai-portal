// PTE Core Mock Test — what a student may see of their answers, before and after the attempt is
// completed. Pure functions only (no database access): routes/pteCoreMock.js, routes/testSessions.js
// and routes/submissions.js load the data and call these.
//
//   While an attempt is IN PROGRESS, nothing that reveals how an answer was marked or what the
//   correct answer is leaves the server: an objective answer's feedback carries the answer key
//   (correctAnswerText, correctIndexes, corrections), and its score says whether it was right.
//   The task components never display these during a mock (they withhold every verdict), so only
//   the student's own answer and the evaluation status are sent.
//
//   Once the attempt is COMPLETED, buildMockReview assembles the full review: every issued
//   question in order (with its answer key and explanation), the student's submission if any,
//   and the reference material the question itself stores.

import { objectiveAnswerKey } from "./scoring/index.js";

const PTE_CORE = "pte-core";

/** Fields of a submission that reveal its marking or the answer key. */
export const WITHHELD_DURING_TEST = Object.freeze(["score", "maxScore", "feedback", "scoringMethod", "mark"]);

/** True for a PTE Core mock attempt that is still being taken. */
export function isLivePteCoreAttempt(session) {
  return Boolean(session) && session.testType === PTE_CORE && session.status === "IN_PROGRESS";
}

/** A submission (document or plain row) without its marking — what an in-progress attempt may see. */
export function withoutMarking(submission) {
  if (!submission) return submission;
  const plain = typeof submission.toJSON === "function" ? submission.toJSON() : { ...submission };
  for (const field of WITHHELD_DURING_TEST) delete plain[field];
  return plain;
}

/** `rows` as the attempt may see them: unchanged once it is finished, without marking while live. */
export function rowsForAttempt(session, rows) {
  return isLivePteCoreAttempt(session) ? (rows || []).map(withoutMarking) : rows;
}

// What a completed review shows of a question: its content, answer key and explanation. Only
// question-bank content — nothing about other students, and no admin-only bookkeeping.
const REVIEW_QUESTION_FIELDS = [
  "_id", "section", "type", "title", "prompt", "passage", "transcript", "content", "imageUrl", "audioUrl",
  "options", "answer", "explanation", "evaluationType", "maxScore"
];

function reviewQuestion(question) {
  const plain = typeof question?.toObject === "function" ? question.toObject() : question;
  const out = {};
  for (const field of REVIEW_QUESTION_FIELDS) if (plain?.[field] !== undefined) out[field] = plain[field];
  return out;
}

/**
 * Reference material a subjective question stores, labelled by what it is. Only what the question
 * bank holds — nothing is generated. A reference is one acceptable response, not the only one.
 *   text      — the text the student had to reproduce (Read Aloud's passage, Repeat Sentence's audio)
 *   sample    — a stored sample / model answer (e.g. Describe Image, Answer Short Question)
 *   recording — what the audio said (Summarize Spoken Text, Retell Lecture), for comparison
 */
export function subjectiveReference(question) {
  if (!question || question.evaluationType === "objective") return null;
  const answer = typeof question.answer === "string" && question.answer.trim() ? question.answer.trim() : null;
  const transcript = typeof question.transcript === "string" && question.transcript.trim() ? question.transcript.trim() : null;
  const passage = typeof question.passage === "string" && question.passage.trim() ? question.passage.trim() : null;
  const reference = { text: null, sample: null, recording: null };
  if (question.type === "read-aloud") reference.text = passage || answer;
  else if (question.type === "repeat-sentence") reference.text = transcript || answer;
  else {
    reference.sample = answer;
    if (question.section === "speaking" || question.section === "listening") reference.recording = transcript;
  }
  return reference.text || reference.sample || reference.recording ? reference : null;
}

const questionKey = row => {
  const q = row?.question;
  const id = q && typeof q === "object" ? q._id : q;
  return id ? String(id) : null;
};

/**
 * The review of one COMPLETED attempt: one item per question the attempt issued, in issue order.
 *   { number, question, answerKey, reference, submission }
 * `questions` are the full question documents (any order); `rows` the attempt's submissions as
 * loadSessionResults returns them. A question answered twice (should not happen) keeps the latest.
 * A question no longer in the bank is still listed, flagged `missing`, rather than dropped.
 */
export function buildMockReview(session, questions, rows) {
  const byId = new Map((questions || []).map(q => [String(q._id), q]));
  const submissionFor = new Map();
  for (const row of rows || []) {
    const key = questionKey(row);
    if (!key) continue;
    const kept = submissionFor.get(key);
    if (!kept || new Date(row.createdAt || 0) >= new Date(kept.createdAt || 0)) submissionFor.set(key, row);
  }
  return (session?.questionIds || []).map((id, index) => {
    const question = byId.get(String(id));
    const submission = submissionFor.get(String(id)) || null;
    // The submission's populated question is the student-safe copy; the review's own copy below is
    // the full one, so it is not sent twice.
    const plainSubmission = submission
      ? (({ question: _q, ...rest }) => rest)(typeof submission.toJSON === "function" ? submission.toJSON() : submission)
      : null;
    if (!question) {
      return { number: index + 1, questionId: String(id), missing: true, question: null, answerKey: null, reference: null, submission: plainSubmission };
    }
    return {
      number: index + 1,
      questionId: String(id),
      question: reviewQuestion(question),
      answerKey: objectiveAnswerKey(question),
      reference: subjectiveReference(question),
      submission: plainSubmission
    };
  });
}
