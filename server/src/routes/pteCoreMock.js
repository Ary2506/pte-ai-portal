import express from "express";
import mongoose from "mongoose";
import Question from "../models/Question.js";
import Submission from "../models/Submission.js";
import TestSession from "../models/TestSession.js";
import MockPaper from "../models/MockPaper.js";
import { requireAuth, requireActiveSubscription } from "../middleware/auth.js";
import { SECTIONS } from "../sections.js";
import { isFullAccess, sectionStatus } from "../utils/subscription.js";
import { asyncRoute } from "../utils/asyncRoute.js";
import { TRANSCRIPT_IS_ANSWER } from "../transcriptPolicy.js";
import { recordLearningActivity } from "../utils/streak.js";
// No overall time limit: an attempt has no expiresAt and never expires (see expireIfNeeded in
// testSessions.js). Timing is per question, on the client (client/src/practice/mockTimers.js).
import { loadSessionResults, markForSubmission } from "./testSessions.js";
import { buildMockReview, rowsForAttempt } from "../mockReview.js";
import {
  PTE_CORE_MOCK_COUNT, PTE_CORE_MOCK_PLAN, PTE_CORE_MOCK_PLAN_SIGNATURE, PTE_CORE_MOCK_SECTION_ORDER, questionsPerTask,
  inSectionOrder, planInSectionOrder, withCurrentLabels, withAttemptLimits, questionsPerAttempt
} from "../pteCoreMockPlan.js";

/** An attempt as sent to the student, its tasks named as in the current plan (nothing stored changes). */
function presentSession(session) {
  const plain = typeof session?.toJSON === "function" ? session.toJSON() : session;
  return { ...plain, taskPlan: withCurrentLabels(plain.taskPlan) };
}

// PTE Core Mock Test — five fixed, complete four-skill examinations (Mock Test 1-5) built from
// pteCoreMockPlan.js.
//
//   GET  /api/pte-core-mock/plan            the five mocks: ready or not, size, the student's attempts
//   POST /api/pte-core-mock                 start an attempt at Mock Test N ({ mockNumber })
//
// Each mock's paper is built once and stored (models/MockPaper.js): every attempt at Mock Test N
// gets the same questions in the same order, and no question appears in two mocks.
//   GET  /api/pte-core-mock/active          resume the attempt in progress (same questions, answers so far)
//   POST /api/pte-core-mock/:id/complete    finish and score
//   GET  /api/pte-core-mock/:id/result      a finished attempt's report, for reopening it
//
// Everything else is the existing infrastructure, unchanged: answers go through POST
// /api/submissions (testSessionId + questionId, which already checks ownership, expiry, membership
// and duplicates), every answer is evaluated by the same scorers/AI as practice, and each answer's
// mark comes from markForSubmission — the same 1 / 0.5 / 0 rule the original mock used. Sessions
// are TestSession documents with testType "pte-core", so My Results, the dashboard streak and the
// admin Mock Attempts view all see them with no change.

const router = express.Router();
router.use(requireAuth, requireActiveSubscription);

const TEST_TYPE = "pte-core";

// A development-only escape hatch for a local database that does not hold the full bank. Off unless
// explicitly set, and ignored in production whatever its value. With it on, a task short of its
// minimum contributes every eligible question it has and the shortfall is stored on the session and
// shown on screen — never silently. Without it, a short bank refuses to start.
// NEVER for a real examination: a paper built this way is incomplete and is labelled as such. Even
// with it on, only active questions are used.
function shortfallOverrideOn() {
  return process.env.NODE_ENV !== "production" && process.env.PTE_CORE_MOCK_ALLOW_SHORTFALL === "true";
}

/** Fisher-Yates, in place. */
function shuffle(items) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

const bucketKey = (section, type) => `${section}:${type}`;

/**
 * Eligible question ids per plan task: ACTIVE ONLY, in the task's own section and type. Ids only.
 *
 * This is the single source for every availability count, the minimum-availability check and the
 * random selection, so an inactive question can never be counted, checked or picked. `active: true`
 * matches only questions explicitly active — inactive ones are excluded even when the active ones
 * fall short, and they are never read for writing, activated or changed in any way.
 */
async function eligibleBuckets() {
  const rows = await Question.find(
    { active: true, $or: PTE_CORE_MOCK_PLAN.map(t => ({ section: t.section, type: t.type })) },
    "_id section type"
  ).lean();
  const buckets = new Map(PTE_CORE_MOCK_PLAN.map(t => [bucketKey(t.section, t.type), []]));
  for (const row of rows) buckets.get(bucketKey(row.section, row.type))?.push(row._id);
  return buckets;
}

function shortfallsFor(buckets) {
  return PTE_CORE_MOCK_PLAN
    .map(t => {
      const available = buckets.get(bucketKey(t.section, t.type)).length; // active questions only
      const required = questionsPerTask(t);
      return { section: t.section, type: t.type, label: t.label, required, available, needed: Math.max(0, required - available) };
    })
    .filter(s => s.available < s.required);
}

/**
 * What a student may see of a question during the test. The same rules GET /api/questions applies
 * to practice, applied to every question in the paper (a mock is closed-book, so `answer` is
 * withheld for every type, as the original mock did):
 *   - no answer key, no explanation;
 *   - no transcript where the transcript is the answer (transcriptPolicy.js);
 *   - inline answer keys inside `content` (blank answers, incorrect-word flags) removed.
 */
const STUDENT_SAFE_FIELDS = "-answer -explanation";
function studentSafe(question) {
  if (TRANSCRIPT_IS_ANSWER.has(question.type)) delete question.transcript;
  if (question.evaluationType === "objective" && Array.isArray(question.content)) {
    question.content = question.content.map(part => {
      if (part?.type === "blank") { const { answer, ...rest } = part; return rest; }
      if (part?.type === "word") { const { isIncorrect, answer, ...rest } = part; return rest; }
      return part;
    });
  }
  return question;
}

/**
 * The issued questions, student-safe, in the order the session issued them.
 * `activeOnly` is used when a paper is being created: a question deactivated between selection and
 * this read is left out (and the start is refused below) rather than issued.
 */
async function issuedQuestions(questionIds, { activeOnly = false } = {}) {
  const filter = { _id: { $in: questionIds } };
  if (activeOnly) filter.active = true;
  const docs = await Question.find(filter).select(STUDENT_SAFE_FIELDS).lean();
  const byId = new Map(docs.map(d => [String(d._id), studentSafe(d)]));
  return questionIds.map(id => byId.get(String(id))).filter(Boolean);
}

function fullAccessDenial(user) {
  if (isFullAccess(user)) return null;
  return {
    message: "Mock tests need all four sections active. Contact the administrator to add the missing ones.",
    code: "MOCK_REQUIRES_FULL_ACCESS",
    missingSections: SECTIONS.filter(s => sectionStatus(user, s) !== "ACTIVE")
  };
}

async function ownedPteCoreSession(req, res) {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(404).json({ message: "Test session not found", code: "NOT_FOUND" });
    return null;
  }
  const session = await TestSession.findById(req.params.id);
  if (!session || session.testType !== TEST_TYPE || String(session.user) !== String(req.user._id)) {
    res.status(404).json({ message: "Test session not found", code: "NOT_FOUND" });
    return null;
  }
  return session;
}

/** loadSessionResults' rows plus `hasAudio`, so the report offers Share only where a recording exists. */
async function resultsWithAudioFlag(sessionId) {
  const [results, audio] = await Promise.all([
    loadSessionResults(sessionId),
    Submission.find({ testSession: sessionId, audioPath: { $nin: [null, ""] } }).select("_id").lean()
  ]);
  const withAudio = new Set(audio.map(a => String(a._id)));
  return results.map(r => ({ ...r, hasAudio: withAudio.has(String(r._id)) }));
}

// ---------------------------------------------------------------------------------------------
// The five fixed papers.

const MOCK_NUMBERS = Array.from({ length: PTE_CORE_MOCK_COUNT }, (_, i) => i + 1);
const taskKey = task => bucketKey(task.section, task.type);
const shortfallMessage = shortfalls => shortfalls
  .map(s => `${s.label} (${s.section}: ${s.available} active of ${s.required} required — ${s.needed} more active needed)`)
  .join(", ");

/**
 * The stored papers built under the CURRENT plan, by mock number. A paper stored under an older
 * plan (other tasks or counts) is left out here, so it is rebuilt, and its questions are free for
 * the rebuilt papers.
 */
async function savedPapers() {
  const papers = await MockPaper.find({ number: { $in: MOCK_NUMBERS }, planSignature: PTE_CORE_MOCK_PLAN_SIGNATURE }).lean();
  return new Map(papers.map(p => [p.number, p]));
}

/** How many stored papers use each question id. */
function usageCounts(saved) {
  const usage = new Map();
  for (const paper of saved.values()) {
    for (const id of paper.questionIds) usage.set(String(id), (usage.get(String(id)) || 0) + 1);
  }
  return usage;
}

/**
 * Up to `count` questions from one task's active `bucket`, preferring the least-used: every question
 * no mock uses comes first (in random order), and only when those run out does it borrow questions
 * other mocks already use — fewest uses first. Never anything in `exclude` (the paper's own
 * questions), so a question never appears twice in one mock. Records what it picks in `usage`.
 */
function pickForTask(bucket, count, usage, exclude = new Set()) {
  // Shuffle, then a stable sort on usage: random among equally-used questions, unused ones first.
  const candidates = shuffle(bucket.filter(id => !exclude.has(String(id))))
    .sort((a, b) => (usage.get(String(a)) || 0) - (usage.get(String(b)) || 0));
  const picked = candidates.slice(0, count);
  for (const id of picked) usage.set(String(id), (usage.get(String(id)) || 0) + 1);
  return picked;
}

/**
 * Proposes a paper for every mock number that has none yet. Pure — nothing is saved here.
 *
 * Every task gets its fixed count (questionsPerTask: the range's upper limit), so all five papers
 * are the same size, and only ACTIVE questions are used (eligibleBuckets). Each paper takes
 * questions no other mock uses wherever the bank has enough; only for a task whose bank is too small
 * for that does it reuse questions from other mocks, as few and as evenly spread as possible
 * (pickForTask). A paper is refused — never built smaller — only when a task has fewer active
 * questions in total than one paper needs; it then comes back with its `shortfalls` instead.
 */
function proposePapers(saved, buckets) {
  const usage = usageCounts(saved);
  const missing = MOCK_NUMBERS.filter(n => !saved.has(n));
  const shortfalls = PTE_CORE_MOCK_PLAN
    .map(task => {
      const available = buckets.get(taskKey(task)).length;
      const required = questionsPerTask(task);
      return { section: task.section, type: task.type, label: task.label, required, available, needed: Math.max(0, required - available) };
    })
    .filter(s => s.available < s.required);
  const proposals = new Map();

  for (const number of missing) {
    if (shortfalls.length) {
      proposals.set(number, { number, shortfalls });
      continue;
    }
    const taskPlan = [];
    const questionIds = [];
    for (const task of PTE_CORE_MOCK_PLAN) {
      const picked = pickForTask(buckets.get(taskKey(task)), questionsPerTask(task), usage);
      questionIds.push(...picked);
      taskPlan.push({ section: task.section, type: task.type, label: task.label, min: task.min, max: task.max, issued: picked.length });
    }
    proposals.set(number, { number, shortfalls: [], taskPlan, questionIds });
  }
  return proposals;
}

/**
 * Builds and stores every paper that does not exist yet (or was stored under an older plan) and that
 * the bank can fill. A paper stored under the current plan is never rebuilt. One build at a time
 * within this process; across server instances the unique `number` index keeps a mock from being
 * stored twice.
 */
let buildingPapers = null;
function ensurePapers() {
  if (buildingPapers) return buildingPapers;
  buildingPapers = (async () => {
    const saved = await savedPapers();
    if (saved.size >= PTE_CORE_MOCK_COUNT) return saved;
    const proposals = proposePapers(saved, await eligibleBuckets());
    for (const proposal of proposals.values()) {
      if (proposal.shortfalls.length) continue;
      try {
        // Replaces a paper of this number stored under an older plan, or creates it. If a current
        // paper for this number already exists (another instance built it), the filter does not
        // match, the upsert's insert hits the unique index (11000), and that paper is kept.
        await MockPaper.updateOne(
          { number: proposal.number, planSignature: { $ne: PTE_CORE_MOCK_PLAN_SIGNATURE } },
          { $set: { planSignature: PTE_CORE_MOCK_PLAN_SIGNATURE, taskPlan: proposal.taskPlan, questionIds: proposal.questionIds } },
          { upsert: true }
        );
      } catch (error) {
        if (error?.code !== 11000) throw error;
      }
    }
    return savedPapers();
  })().finally(() => { buildingPapers = null; });
  return buildingPapers;
}

/**
 * A stored paper, checked before it is issued. A question that has since been deactivated (or
 * deleted) is never issued: it is swapped, in the same position, for an active question of the same
 * task — one no mock uses if there is one, otherwise the least-used one from another mock, never one
 * already in this paper — and the paper is stored with the swap so every later attempt agrees.
 * Every other question stays exactly as it was. Returns { paper } or { shortfalls } when the task
 * has no active question left that this paper does not already contain.
 */
async function paperReadyToIssue(paper, saved) {
  const active = await Question.find({ _id: { $in: paper.questionIds }, active: true }).select("_id").lean();
  const activeIds = new Set(active.map(q => String(q._id)));
  if (activeIds.size === paper.questionIds.length) return { paper };

  // Which task each position belongs to, from the paper's own per-task counts.
  const taskAt = [];
  for (const task of paper.taskPlan) for (let i = 0; i < task.issued; i++) taskAt.push(task);

  const buckets = await eligibleBuckets();
  const usage = usageCounts(saved);
  const inPaper = new Set(paper.questionIds.map(String));
  const replaced = [...paper.questionIds];
  const short = new Map();
  paper.questionIds.forEach((id, position) => {
    if (activeIds.has(String(id))) return;
    const task = taskAt[position];
    if (!task) return;
    const key = taskKey(task);
    const [replacement] = pickForTask(buckets.get(key) || [], 1, usage, inPaper);
    if (replacement) { replaced[position] = replacement; inPaper.add(String(replacement)); }
    else {
      const entry = short.get(key) || { section: task.section, type: task.type, label: task.label, required: task.issued, available: task.issued, needed: 0 };
      entry.available -= 1;
      entry.needed += 1;
      short.set(key, entry);
    }
  });
  if (short.size) return { shortfalls: [...short.values()] };

  // Guarded on the paper still holding what was read, so two attempts repairing at once cannot
  // both write; the loser simply re-reads the stored result.
  const write = await MockPaper.updateOne({ _id: paper._id, questionIds: paper.questionIds }, { $set: { questionIds: replaced } });
  if (!write.modifiedCount) return { paper: await MockPaper.findById(paper._id).lean() };
  return { paper: { ...paper, questionIds: replaced } };
}

/** Development override only: a one-off, unsaved short paper for a mock the bank cannot fill. */
function unsavedShortPaper(saved, buckets) {
  const usage = usageCounts(saved);
  const taskPlan = [];
  const questionIds = [];
  for (const task of PTE_CORE_MOCK_PLAN) {
    const picked = pickForTask(buckets.get(taskKey(task)), questionsPerTask(task), usage);
    questionIds.push(...picked);
    taskPlan.push({ section: task.section, type: task.type, label: task.label, min: task.min, max: task.max, issued: picked.length });
  }
  return { taskPlan, questionIds };
}

router.get("/plan", asyncRoute(async (req, res) => {
  // Read-only: a paper not built yet is only previewed here (nothing is stored on a GET).
  const [buckets, saved, completed] = await Promise.all([
    eligibleBuckets(),
    savedPapers(),
    TestSession.find({ user: req.user._id, testType: TEST_TYPE, status: "COMPLETED", mockNumber: { $in: MOCK_NUMBERS } })
      .sort({ submittedAt: -1 }).select("mockNumber totalScore totalMaxScore submittedAt").lean()
  ]);
  const proposals = proposePapers(saved, buckets);
  const shortfalls = shortfallsFor(buckets);
  // Every mock has the same size: each task's upper limit.
  // As an attempt issues it (one Summarize Spoken Text; see withAttemptLimits).
  const questionsPerMock = PTE_CORE_MOCK_PLAN.reduce((a, t) => a + questionsPerAttempt(t), 0);
  const minQuestions = questionsPerMock;
  const maxQuestions = questionsPerMock;
  const mocks = MOCK_NUMBERS.map(number => {
    const paper = saved.get(number);
    const proposal = proposals.get(number);
    const attempts = completed.filter(s => s.mockNumber === number);
    const mockShortfalls = paper ? [] : proposal?.shortfalls || [];
    return {
      number,
      built: Boolean(paper),
      ready: Boolean(paper) || mockShortfalls.length === 0 || shortfallOverrideOn(),
      totalQuestions: paper ? withAttemptLimits(paper.taskPlan, paper.questionIds).questionIds.length : questionsPerMock,
      shortfalls: mockShortfalls,
      attempts: attempts.length,
      lastResult: attempts[0]
        ? { totalScore: attempts[0].totalScore, totalMaxScore: attempts[0].totalMaxScore, submittedAt: attempts[0].submittedAt }
        : null
    };
  });
  res.json({
    sections: PTE_CORE_MOCK_SECTION_ORDER,
    // Described in the order an attempt runs (PTE_CORE_MOCK_SECTION_ORDER).
    plan: planInSectionOrder().map(t => ({ ...t, perMock: questionsPerAttempt(t), available: buckets.get(bucketKey(t.section, t.type)).length })),
    mocks,
    questionsPerMock,
    shortfalls,
    shortfallOverride: shortfallOverrideOn(),
    ready: mocks.some(m => m.ready),
    minQuestions,
    maxQuestions
  });
}));

router.post("/", asyncRoute(async (req, res) => {
  const denied = fullAccessDenial(req.user);
  if (denied) return res.status(403).json(denied);

  const mockNumber = Number(req.body?.mockNumber);
  if (!Number.isInteger(mockNumber) || !MOCK_NUMBERS.includes(mockNumber)) {
    return res.status(400).json({ message: `Choose a mock test from 1 to ${PTE_CORE_MOCK_COUNT}.`, code: "VALIDATION_ERROR" });
  }

  const saved = await ensurePapers();
  let paper = saved.get(mockNumber);
  let shortfalls = [];
  if (paper) {
    const checked = await paperReadyToIssue(paper, saved);
    if (checked.shortfalls) {
      return res.status(409).json({
        message: `Mock Test ${mockNumber} cannot start: some of its questions were deactivated and there are no other active questions to replace them for `
          + shortfallMessage(checked.shortfalls) + ".",
        code: "MOCK_BANK_INSUFFICIENT",
        shortfalls: checked.shortfalls
      });
    }
    paper = checked.paper;
  } else {
    // A task has fewer active questions in total than one mock needs.
    const buckets = await eligibleBuckets();
    shortfalls = proposePapers(saved, buckets).get(mockNumber)?.shortfalls || [];
    if (!shortfallOverrideOn()) {
      return res.status(409).json({
        message: `Mock Test ${mockNumber} cannot start: the question bank does not hold enough active questions for `
          + shortfallMessage(shortfalls) + ".",
        code: "MOCK_BANK_INSUFFICIENT",
        shortfalls
      });
    }
    paper = unsavedShortPaper(saved, buckets);
  }

  // The stored paper is kept exactly as built; this attempt takes the same questions in section
  // order (Speaking -> Writing -> Reading -> Listening), each section's own order unchanged.
  // Then each task cut to its per-attempt limit: exactly one Summarize Spoken Text, the paper's
  // first (withAttemptLimits). The stored paper is not changed.
  const ordered = inSectionOrder(paper.taskPlan, paper.questionIds);
  const { taskPlan, questionIds } = withAttemptLimits(ordered.taskPlan, ordered.questionIds);
  if (!questionIds.length) {
    return res.status(409).json({ message: "No practice questions are available to build a mock test right now.", code: "NO_QUESTIONS" });
  }
  const questions = await issuedQuestions(questionIds, { activeOnly: true });
  // A question deactivated in the moment between selection and this read: refuse rather than issue
  // a paper that is short of what was planned or that contains an inactive question.
  if (questions.length !== questionIds.length) {
    return res.status(409).json({
      message: "The question bank changed while your test was being prepared. Please press Start again.",
      code: "MOCK_BANK_CHANGED"
    });
  }

  // One attempt open at a time: an unfinished PTE Core attempt is abandoned by starting another.
  // Sessions of the original mock are left exactly as they are.
  await TestSession.updateMany({ user: req.user._id, testType: TEST_TYPE, status: "IN_PROGRESS" }, { status: "ABANDONED" });

  const startedAt = new Date();
  const session = await TestSession.create({
    user: req.user._id,
    testType: TEST_TYPE,
    mockNumber,
    totalQuestions: questions.length,
    questionIds: questions.map(q => q._id),
    startedAt,
    // No expiresAt: the PTE Core Mock Test has no overall time limit.
    taskPlan: withCurrentLabels(taskPlan),
    shortfalls
  });

  res.status(201).json({ testSession: session, questions });
}));

// The newest PTE Core attempt decides what the start screen shows:
//   in progress -> resume it (same questions, answers so far);
//   anything else -> nothing to resume.
// There is no overall time limit, so an attempt in progress is never ended or scored for running
// out of time.
router.get("/active", asyncRoute(async (req, res) => {
  const session = await TestSession.findOne({ user: req.user._id, testType: TEST_TYPE }).sort({ startedAt: -1 });
  if (!session) return res.json({ testSession: null });
  if (session.status !== "IN_PROGRESS") return res.json({ testSession: null });

  const questions = await issuedQuestions(session.questionIds);
  // In progress: the student's own answers only — no score, feedback or answer key (mockReview.js).
  const submissions = rowsForAttempt(session, await loadSessionResults(session._id));
  res.json({ testSession: presentSession(session), questions, submissions });
}));

router.post("/:id/complete", asyncRoute(async (req, res) => {
  const session = await ownedPteCoreSession(req, res);
  if (!session) return;
  if (session.status === "COMPLETED") {
    return res.status(409).json({ message: "This test has already been completed", code: "SESSION_ALREADY_COMPLETED" });
  }
  if (session.status === "ABANDONED") {
    return res.status(409).json({ message: "This attempt was replaced by a newer one and cannot be submitted.", code: "SESSION_ABANDONED" });
  }
  // IN_PROGRESS — or EXPIRED, which only an attempt that ran out of time under the former overall
  // clock can be (nothing marks an attempt EXPIRED any more): it is still scored, from the answers
  // it has. The original mock refused to score an expired attempt, so it produced no result at all.
  const timedOut = session.status === "EXPIRED";

  // Claimed atomically, so two finishes at once (two tabs at time-up) cannot both score it.
  const claim = await TestSession.updateOne(
    { _id: session._id, status: { $in: ["IN_PROGRESS", "EXPIRED"] }, submittedAt: null },
    { $set: { status: "COMPLETED", submittedAt: new Date() } }
  );
  if (!claim.modifiedCount) {
    return res.status(409).json({ message: "This test has already been completed", code: "SESSION_ALREADY_COMPLETED" });
  }
  const claimed = await TestSession.findById(session._id);

  // The same marking as the original mock's completion (routes/testSessions.js): each answer is
  // worth markForSubmission's 1 / 0.5 / 0, and each section is marked out of the questions it
  // ISSUED, so an unanswered question counts against the total.
  const submissions = await Submission.find({ testSession: claimed._id });
  const issued = await Question.find({ _id: { $in: claimed.questionIds } }).select("section").lean();
  const issuedPerSection = new Map(PTE_CORE_MOCK_SECTION_ORDER.map(s => [s, 0]));
  for (const q of issued) if (issuedPerSection.has(q.section)) issuedPerSection.set(q.section, issuedPerSection.get(q.section) + 1);
  const sectionScores = PTE_CORE_MOCK_SECTION_ORDER.map(section => ({
    section,
    score: submissions.filter(s => s.section === section).reduce((a, s) => a + markForSubmission(s), 0),
    maxScore: issuedPerSection.get(section) || 0
  }));

  claimed.sectionScores = sectionScores;
  claimed.totalScore = sectionScores.reduce((a, s) => a + s.score, 0);
  claimed.totalMaxScore = sectionScores.reduce((a, s) => a + s.maxScore, 0);
  claimed.pendingSubjective = submissions.some(s => s.evaluationStatus === "PENDING");
  await claimed.save();

  // Same as the original mock: completing one counts toward the learning streak; never blocks.
  await recordLearningActivity(req.user).catch(() => {});

  const results = await resultsWithAudioFlag(claimed._id);
  res.json({ testSession: presentSession(claimed), results, timedOut });
}));

router.get("/:id/result", asyncRoute(async (req, res) => {
  const session = await ownedPteCoreSession(req, res);
  if (!session) return;
  if (session.status !== "COMPLETED") {
    return res.status(409).json({ message: "This test has not been completed yet.", code: "SESSION_NOT_COMPLETED" });
  }
  const results = await resultsWithAudioFlag(session._id);
  res.json({ testSession: presentSession(session), results });
}));

// Answer review of a COMPLETED attempt: every question it issued, in order, with the student's
// submission (if any), the question's own answer key and explanation, and any reference answer the
// question stores. Refused while the attempt is in progress, so no answer key can reach the browser
// before the test is finished. Read-only: nothing is evaluated, scored or stored here. Questions
// deactivated since are still shown (they were part of this attempt); nothing is reactivated.
router.get("/:id/review", asyncRoute(async (req, res) => {
  const session = await ownedPteCoreSession(req, res);
  if (!session) return;
  if (session.status !== "COMPLETED") {
    return res.status(409).json({ message: "Answers can be reviewed once the test has been completed.", code: "SESSION_NOT_COMPLETED" });
  }
  const [questions, rows] = await Promise.all([
    Question.find({ _id: { $in: session.questionIds } }).lean(),
    resultsWithAudioFlag(session._id)
  ]);
  res.json({ testSession: presentSession(session), items: buildMockReview(session, questions, rows) });
}));

export default router;
