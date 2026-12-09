// PTE Core Mock Test — scoring of one completed attempt from the student's ACTUAL answers.
//
// Pure functions only (no UI, no requests); pages/CoreMock.jsx shows the result. Nothing here is
// stored: it is computed from the attempt's per-answer results each time the result is shown, so a
// late evaluation (or a successful retry) is reflected as soon as the result is reopened.
//
// How an answer earns credit (0 to 1):
//   The question's own scorer already awards task-specific marks — server/src/scoring/objective.js
//   for objective tasks (per blank, per correct pair, per word, +1/−1 per option, …) and the AI
//   evaluation (or Repeat Sentence's word alignment) for speaking and writing, each as score out of
//   maxScore. Credit = score ÷ maxScore, so partial answers keep exactly the partial marks their
//   scorer gave, an incorrect answer earns 0, and nothing is added for merely answering.
//   Within a section, every question the attempt issued carries the same weight (below): the
//   scorers' maxScore scales are not comparable (an AI score is out of 90, a single choice out of 1,
//   a fill-in-the-blanks out of its number of blanks), and no official per-task weights exist.
//
// An answer that has no final evaluation never earns credit and is never counted as wrong:
//   PENDING / PROCESSING  — evaluation still running: its skill is pending.
//   FAILED                — evaluation failed (a retry may follow): its skill is incomplete.
//   heuristic             — scored by the length-based fallback used only when no AI service is
//                           configured; that is an estimate, not an evaluation of the answer.
//
// Scores out of 90 — one scale for everything:
//   Question credit  = awarded marks ÷ the question's own maximum marks (0–1; see answerOutcome).
//   Skill score      = (sum of question credits ÷ questions issued in that skill) × 90, so every
//                      attempt is scored on its own issued questions and an unanswered question
//                      counts 0. Each skill is 0–90 on its own. Rounded to 0.01.
//   Overall score    = (Speaking + Writing + Reading + Listening) ÷ 4, from the four ROUNDED skill
//                      scores, rounded to 0.01 — so it is always the average of what is shown.
//   Overall appears only when all four skills are final (nothing pending, failed or unscored).

export const SCORE_MAX = 90;

export const MOCK_SKILLS = Object.freeze([
  { key: "listening", label: "Listening", sections: ["listening"] },
  { key: "reading", label: "Reading", sections: ["reading"] },
  { key: "speaking", label: "Speaking", sections: ["speaking"] },
  { key: "writing", label: "Writing", sections: ["writing"] }
]);

const UNFINISHED = new Set(["PENDING", "PROCESSING"]);

// Scores are carried as whole hundredths (integers), so the average is taken of exactly the
// figures shown: 72, 80, 68, 80 -> 75, never 74.99999.
const MAX_HUNDREDTHS = SCORE_MAX * 100; // 9000

/**
 * A score out of 90, in hundredths: (sum of `credits` ÷ `issued`) × 90, each credit clamped to 0–1.
 * `issued` is the number of questions the skill (or task) issued; answers it lacks count as 0.
 */
export function scoreHundredths(credits, issued) {
  if (!(issued > 0)) return 0;
  const earned = (credits || []).reduce((sum, credit) => sum + Math.min(1, Math.max(0, credit)), 0);
  return Math.min(MAX_HUNDREDTHS, Math.max(0, Math.round((earned / issued) * MAX_HUNDREDTHS)));
}

/** Hundredths as a score (e.g. 7525 -> 75.25). */
export const fromHundredths = hundredths => hundredths / 100;

/**
 * What one submitted answer counts for.
 *   { state: "scored", credit, label }                   label: "correct" | "partial" | "incorrect"
 *   { state: "pending" | "failed" | "unscored" | "invalid", credit: null, label: null }
 * Correct / Partly correct / Incorrect: AI-evaluated answers keep the existing thresholds the server
 * sends as `mark` (1 / 0.5 / 0); objective answers follow their credit (full / some / none).
 */
export function answerOutcome(row) {
  const status = row?.evaluationStatus || "COMPLETED";
  if (UNFINISHED.has(status)) return { state: "pending", credit: null, label: null };
  if (status === "FAILED") return { state: "failed", credit: null, label: null };
  if (status !== "COMPLETED") return { state: "invalid", credit: null, label: null };
  if (row?.scoringMethod === "heuristic") return { state: "unscored", credit: null, label: null };
  const score = Number(row?.score);
  const max = Number(row?.maxScore);
  const hasScore = row?.score !== null && row?.score !== undefined && Number.isFinite(score) && Number.isFinite(max) && max > 0 && score >= 0;
  // A row without score/maxScore but with the server's own per-answer mark (1 / 0.5 / 0) uses that
  // mark — still the server's award, never an invented one. Without either, it cannot be scored.
  const serverMark = [0, 0.5, 1].includes(row?.mark) ? row.mark : null;
  if (!hasScore && serverMark === null) return { state: "invalid", credit: null, label: null };
  const credit = hasScore ? Math.min(1, score / max) : serverMark;
  let label;
  if (row?.evaluationType === "subjective" && (row?.mark === 1 || row?.mark === 0.5 || row?.mark === 0)) {
    label = row.mark === 1 ? "correct" : row.mark === 0.5 ? "partial" : "incorrect";
  } else {
    label = credit >= 1 ? "correct" : credit > 0 ? "partial" : "incorrect";
  }
  return { state: "scored", credit, label };
}

const questionKey = row => {
  const id = row?.question && typeof row.question === "object" ? row.question._id : row?.question;
  return id ? String(id) : null;
};

/**
 * The attempt's answers, each counted once: at most one per issued question (if a question somehow
 * has two submissions, only the latest counts), and only answers to questions this attempt issued.
 */
export function countedAnswers(testSession, rows) {
  const issued = Array.isArray(testSession?.questionIds) && testSession.questionIds.length
    ? new Set(testSession.questionIds.map(String))
    : null;
  const byQuestion = new Map();
  const loose = [];
  for (const row of rows || []) {
    const key = questionKey(row);
    if (!key) { loose.push(row); continue; }
    if (issued && !issued.has(key)) continue;
    const kept = byQuestion.get(key);
    if (!kept || new Date(row?.createdAt || 0) > new Date(kept?.createdAt || 0)) byQuestion.set(key, row);
  }
  return [...byQuestion.values(), ...loose];
}

/** Questions issued per section: the attempt's own sectionScores maxScore, else its taskPlan. */
export function issuedPerSection(testSession) {
  const issued = new Map();
  for (const entry of testSession?.sectionScores || []) {
    const max = Number(entry?.maxScore);
    if (entry?.section && Number.isFinite(max) && max > 0) issued.set(entry.section, max);
  }
  if (!issued.size) {
    for (const task of testSession?.taskPlan || []) {
      const n = Number(task?.issued);
      if (task?.section && Number.isFinite(n) && n > 0) issued.set(task.section, (issued.get(task.section) || 0) + n);
    }
  }
  return issued;
}

/**
 * The whole attempt, scored from its answers.
 * skills[]: { key, label, status, score, outOf, earned, maximum, pending, failed, unscored }
 *   score: the skill's score out of `outOf` (90), null unless status is "scored"
 *   status: "scored" | "pending" | "failed" | "unscored" | "missing"
 *   earned: credit summed over its answers; maximum: questions the skill issued
 * overall: out of 90, the average of the four skill scores, only when all four are scored.
 */
export function scoreMockAttempt(testSession, rows) {
  const answers = countedAnswers(testSession, rows).map(row => ({ row, outcome: answerOutcome(row) }));
  const issued = issuedPerSection(testSession);

  const skills = MOCK_SKILLS.map(skill => {
    const own = answers.filter(a => skill.sections.includes(a.row?.section));
    const maximum = skill.sections.reduce((sum, section) => sum + (issued.get(section) || 0), 0);
    const count = state => own.filter(a => a.outcome.state === state).length;
    const pending = count("pending");
    const failed = count("failed");
    const unscored = count("unscored");
    const invalid = count("invalid");
    const credits = own.filter(a => a.outcome.state === "scored").map(a => a.outcome.credit);
    const earned = credits.reduce((sum, credit) => sum + credit, 0);
    let status = "scored";
    if (pending) status = "pending";
    else if (failed) status = "failed";
    else if (unscored) status = "unscored";
    else if (invalid || maximum <= 0 || own.length > maximum) status = "missing";
    const hundredths = status === "scored" ? scoreHundredths(credits, maximum) : null;
    return {
      key: skill.key,
      label: skill.label,
      sections: skill.sections,
      status,
      score: hundredths === null ? null : fromHundredths(hundredths),
      hundredths,
      outOf: SCORE_MAX,
      earned,
      maximum,
      pending,
      failed,
      unscored
    };
  });

  const complete = skills.every(skill => skill.status === "scored");
  // The average of the four ROUNDED skill scores (in hundredths), rounded to 0.01 — so it is always
  // the average of exactly the four scores shown.
  const overall = complete
    ? fromHundredths(Math.round(skills.reduce((sum, skill) => sum + skill.hundredths, 0) / skills.length))
    : null;
  const of = label => answers.filter(a => a.outcome.label === label).length;
  const totalIssued = [...issued.values()].reduce((a, b) => a + b, 0) || Number(testSession?.totalQuestions) || 0;
  return {
    skills,
    overall,
    complete,
    answers,
    counts: {
      correct: of("correct"),
      partial: of("partial"),
      incorrect: of("incorrect"),
      pending: answers.filter(a => a.outcome.state === "pending").length,
      failed: answers.filter(a => a.outcome.state === "failed").length,
      unscored: answers.filter(a => a.outcome.state === "unscored").length,
      attempted: answers.length,
      notAttempted: Math.max(0, totalIssued - answers.length)
    }
  };
}
