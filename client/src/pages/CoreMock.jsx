import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { NavLink } from "react-router-dom";
import { AlertCircle, BookOpen, CheckCircle2, Flag, Headphones, Lock, Mic, PenLine, Play, RotateCcw, Share2, Trophy } from "lucide-react";
import { api } from "../api.js";
import { Badge, Page, Pager } from "../components/common.jsx";
import { Button, ButtonLink, NavButton } from "../components/Button.jsx";
import { useToast } from "../components/toast.jsx";
import ShareAnswerDialog from "../components/ShareAnswerDialog.jsx";
import { safeLocal, safeSession } from "../safeStorage.js";
import {
  EmptyState, Metric, MetricStrip, PerformanceTable, ScoreRing, SectionHeader, taskLabel, titleCase
} from "../components/analytics.jsx";
import { SECTION_LABELS } from "../practiceTaskRegistry.js";
import { isFullAccess, lockReason, useCurrentUser } from "../access.js";
import { formatRaw } from "../analytics/derive.js";
import { TaskRail } from "../practice/TaskTips.jsx";
import { ReadingTask } from "../practice/Reading.jsx";
import { ListeningTask } from "../practice/Listening.jsx";
import SpeakingTaskModule from "../practice/Speaking.jsx";
import WritingTaskModule from "../practice/Writing.jsx";
import { ConfirmDialog, MockQuestionNav, MockTimer } from "./Mock.jsx";
import { MockResultRow } from "./History.jsx";
import {
  clearMockTimers, MOCK_LISTENING_SECONDS, MOCK_READING_SECONDS, MOCK_SST_SECONDS, readQuestionTimer, writeQuestionTimer
} from "../practice/mockTimers.js";
import { mockDraftSubmission } from "../PracticeObjective.jsx";
import { answerOutcome, scoreMockAttempt } from "../analytics/mockScoring.js";

// PTE Core Mock Test — one timed, four-skill examination (Speaking -> Writing -> Reading ->
// Listening) built server-side from server/src/pteCoreMockPlan.js. It replaces the original mock's
// page at /mock. Every question is rendered by the SAME component practice uses for that task, in
// its mock mode (testSessionId set: closed-book, one attempt, no verdict until the end), exactly as
// the original mock did. Timer, question overview and finish confirmation are the original mock's
// own components. Scoring is the server's: each answer marked 1 / 0.5 / 0 by the existing rule.

const SECTION_ORDER = ["speaking", "writing", "reading", "listening"];
// Speaking and Writing run forward only: their questions are timed one by one (practice/Speaking.jsx,
// practice/Writing.jsx), so a question once left cannot be reopened, and none can be jumped to.
// Reading and Listening keep free movement among the questions already reached.
const FORWARD_ONLY_SECTIONS = new Set(["speaking", "writing"]);

// Section timers. Reading: one 30-minute timer for the whole section. Listening: Summarize Spoken
// Text has its own 10 minutes; every other Listening question shares one 23-minute timer. Each is a
// stored deadline (mockTimers.js, key "section:<group>"), started the first time a question of its
// group is shown, so moving between questions, refreshing or resuming never restarts it.
const SECTION_TIMER_SECONDS = { reading: MOCK_READING_SECONDS, sst: MOCK_SST_SECONDS, listening: MOCK_LISTENING_SECONDS };
const SECTION_TIMER_GROUPS = ["reading", "sst", "listening"];
function timerGroupOf(question) {
  if (question?.section === "reading") return "reading";
  if (question?.section === "listening") return question.type === "summarize-spoken-text" ? "sst" : "listening";
  return null;
}
const timerKey = group => `section:${group}`;
const SECTION_ICONS = { speaking: Mic, writing: PenLine, reading: BookOpen, listening: Headphones };
const RESULT_ROWS_PER_PAGE = 10;
const LAST_RESULT_KEY = "pte_core_mock_last_result";
// Re-reading a result whose answers are still being evaluated: every 20 s, at most 15 times (5 min).
const PENDING_RESULT_POLL_MS = 20000;
const PENDING_RESULT_MAX_POLLS = 15;

/** "Read Aloud", from the session's own issued plan, falling back to the generic label. */
function taskNameFor(taskPlan, section, type) {
  return (taskPlan || []).find(t => t.section === section && t.type === type)?.label || taskLabel(type);
}

function clampPercent(score, max) {
  return max ? Math.min(100, Math.max(0, Math.round((score / max) * 100))) : null;
}

const round2 = value => Math.round(value * 100) / 100;

/**
 * The marks one answer actually earned, on its own task's scale: score out of maxScore exactly as its
 * scorer awarded them (e.g. 3/5 blanks, 71/90 from the AI evaluation). Only for a final, scored
 * answer; a row carrying only the server's 1 / 0.5 / 0 mark counts as that mark out of 1.
 */
function actualMarksOf(row, outcome) {
  if (outcome?.state !== "scored") return null;
  const score = Number(row?.score);
  const max = Number(row?.maxScore);
  if (row?.score !== null && row?.score !== undefined && Number.isFinite(score) && Number.isFinite(max) && max > 0) {
    return { earned: Math.min(max, Math.max(0, score)), available: max };
  }
  return { earned: outcome.credit, available: 1 };
}

/** Actual marks added up over a list of { row, outcome } answers (final, scored ones only). */
function sumActualMarks(answers) {
  return answers.reduce((total, a) => {
    const marks = actualMarksOf(a.row, a.outcome);
    return marks ? { earned: total.earned + marks.earned, available: total.available + marks.available, scored: total.scored + 1 } : total;
  }, { earned: 0, available: 0, scored: 0 });
}

const formatMarks = marks => (marks && marks.available > 0 ? `${round2(marks.earned)}/${round2(marks.available)}` : "—");

const SKILL_STATUS_BADGE = {
  scored: { tone: "good", text: "Scored" },
  pending: { tone: "warn", text: "Pending" },
  failed: { tone: "bad", text: "Incomplete" },
  unscored: { tone: "neutral", text: "Estimate only" },
  missing: { tone: "neutral", text: "No data" }
};

/**
 * One skill's result, as a card in the same style as the dashboard's cards (stat-card): the skill's
 * own colour and icon, its 10–90 score with a bar, then the actual marks its answers earned.
 */
function SkillScoreCard({ skill, section, answers }) {
  const Icon = SECTION_ICONS[section] || Trophy;
  const marks = sumActualMarks(answers);
  const badge = SKILL_STATUS_BADGE[skill.status] || SKILL_STATUS_BADGE.missing;
  const correct = answers.filter(a => a.outcome.label === "correct").length;
  const fill = skill.score === null ? null : clampPercent(skill.score - 10, 80);
  return <div className="panel stat-card mock-skill-card" data-section={section}>
    <div className="stat-card-head">
      <div className="stat-card-icon"><Icon size={19} aria-hidden="true"/></div>
      <div className="stat-card-title">
        <h3>{SECTION_LABELS[section] || titleCase(section)}</h3>
        <span>{skill.maximum} {skill.maximum === 1 ? "question" : "questions"}</span>
      </div>
      <Badge tone={badge.tone}>{badge.text}</Badge>
    </div>
    <div className="mock-skill-card__score">
      <b className="num-mono">{skill.score ?? "—"}</b><span>/ 90</span>
    </div>
    <div className="mock-skill-card__track" aria-hidden="true">
      {fill !== null && <span className="mock-skill-card__fill" style={{ width: `${fill}%` }}/>}
    </div>
    <div className="stat-card-grid">
      <div><span>Marks</span><b>{formatMarks(marks)}</b></div>
      <div><span>Answered</span><b>{answers.length}/{skill.maximum}</b></div>
      <div><span>Correct</span><b>{correct}</b></div>
    </div>
  </div>;
}

function ShortfallNote({ shortfalls, override }) {
  if (!shortfalls?.length) return null;
  return <div className="mock-locked-note" role="status" style={{ maxWidth: "none", textAlign: "left" }}>
    <AlertCircle size={15} aria-hidden="true" style={{ verticalAlign: "-2px", marginRight: 6 }}/>
    {override
      ? "Development override is on, so this paper is INCOMPLETE and is not a real examination. These tasks have fewer active questions than their minimum: "
      : "The question bank does not hold enough active questions for: "}
    {/* Counts are of ACTIVE questions only, as reported by the server; inactive ones never count. */}
    {shortfalls.map(s => {
      const needed = s.needed ?? Math.max(0, s.required - s.available);
      return `${s.label} (${SECTION_LABELS[s.section] || s.section}: ${s.available} active of ${s.required} required — ${needed} more active ${needed === 1 ? "question" : "questions"} needed)`;
    }).join("; ")}.
    {!override && " The mock test cannot start until these are available. Please contact the administrator."}
  </div>;
}

// The result of one attempt, scored from its actual answers (analytics/mockScoring.js) each time it
// is shown — never from totals stored at submission, which a later evaluation would leave stale.
// `retrying` is the number of failed evaluations being retried right now.
function CoreMockResult({ testSession, rows, timedOut, onStartNew, liveRegions, retrying = 0 }) {
  const [rowsPage, setRowsPage] = useState(1);
  const [reviewing, setReviewing] = useState(null);
  const [sharing, setSharing] = useState(null);
  const [sharedIds, setSharedIds] = useState(() => new Set());
  const onShared = useCallback(() => {
    if (sharing) setSharedIds(ids => new Set(ids).add(sharing._id));
  }, [sharing]);

  // Rows in the order the paper issued them, not the order they were answered in.
  const position = new Map((testSession.questionIds || []).map((id, i) => [String(id), i]));
  const ordered = [...rows].sort((a, b) =>
    (position.get(String(a.question?._id)) ?? 1e9) - (position.get(String(b.question?._id)) ?? 1e9));

  // Scored from the answers themselves (see analytics/mockScoring.js for exactly how).
  const scoring = scoreMockAttempt(testSession, rows);
  const { overall, counts } = scoring;
  const outcomeOf = new Map(scoring.answers.map(a => [a.row, a.outcome]));
  const outcome = r => outcomeOf.get(r) || answerOutcome(r);
  const totalQuestions = testSession.totalQuestions ?? counts.attempted + counts.notAttempted;
  const unresolved = scoring.skills.filter(s => s.status !== "scored");
  const listOf = status => scoring.skills.filter(s => s.status === status).map(s => s.label).join(", ");
  // Actual marks: what the answers earned on their own scales (see actualMarksOf), added up.
  const totalMarks = sumActualMarks(scoring.answers);

  const skillCards = SECTION_ORDER.map(section => {
    const skill = scoring.skills.find(s => s.sections.includes(section));
    if (!skill || skill.maximum <= 0) return null;
    return { section, skill, answers: scoring.answers.filter(a => a.row?.section === section) };
  }).filter(Boolean);

  const taskRows = (testSession.taskPlan || []).map(task => {
    const taskAnswers = scoring.answers.filter(a => a.row.section === task.section && (a.row.question?.type || a.row.type) === task.type);
    const credit = taskAnswers.reduce((sum, a) => sum + (a.outcome.state === "scored" ? a.outcome.credit : 0), 0);
    const awaiting = taskAnswers.some(a => a.outcome.state !== "scored");
    return {
      id: `${task.section}-${task.type}`,
      ...task,
      attempted: taskAnswers.length,
      marks: sumActualMarks(taskAnswers),
      awaiting,
      // Share of the task's full marks, every issued question counted (unanswered ones as 0).
      percent: awaiting ? null : clampPercent(credit, task.issued)
    };
  });

  const rowsTotalPages = Math.max(1, Math.ceil(ordered.length / RESULT_ROWS_PER_PAGE));
  const safeRowsPage = Math.min(rowsPage, rowsTotalPages);
  const visibleRows = ordered.slice((safeRowsPage - 1) * RESULT_ROWS_PER_PAGE, safeRowsPage * RESULT_ROWS_PER_PAGE);
  const canShare = r => r.section === "speaking" && r.evaluationStatus === "COMPLETED" && r.hasAudio;

  return <>{liveRegions}<Page title={`${testSession.mockNumber ? `Mock Test ${testSession.mockNumber}` : "PTE Core Mock Test"} Complete`} subtitle="Your full four-skill examination report.">
    {/* The same hero as the dashboard (command-hero): score ring, then the key figures. */}
    <section className="command-hero exam-report__hero">
      <ScoreRing value={overall} max={90} size={172} caption={overall === null ? "Pending" : "Overall score"}/>
      <div className="command-hero__metrics exam-report__summary">
        <h2>Overall Practice Score</h2>
        <p className="muted">
          {overall === null
            ? "The overall score appears once every skill has been fully evaluated."
            : `${overall} out of 90 — the average of your four skill scores.`}{" "}
          Based on your actual answers — a practice score, not an official Pearson PTE score.
        </p>
        {retrying > 0 && <p className="mock-locked-note" role="status" style={{ margin: "8px 0" }}>
          Retrying the evaluation of {retrying} {retrying === 1 ? "answer" : "answers"}…
        </p>}
        {counts.pending > 0 && <p className="mock-locked-note" role="status" style={{ margin: "8px 0" }}>
          {counts.pending} {counts.pending === 1 ? "answer is" : "answers are"} still being evaluated ({listOf("pending")}).
          {" "}Those scores and the overall score will appear once evaluation is complete — reopen this result to see them.
        </p>}
        {counts.failed > 0 && retrying === 0 && <p className="mock-locked-note" role="status" style={{ margin: "8px 0" }}>
          {counts.failed} {counts.failed === 1 ? "answer" : "answers"} could not be evaluated yet ({listOf("failed")}).
          {" "}They are not counted as wrong: those scores and the overall score stay incomplete until evaluation succeeds.
        </p>}
        {counts.unscored > 0 && <p className="mock-locked-note" role="status" style={{ margin: "8px 0" }}>
          {counts.unscored} {counts.unscored === 1 ? "answer was" : "answers were"} only given an automatic estimate because AI evaluation was unavailable ({listOf("unscored")}).
          {" "}Estimates are not counted, so those scores and the overall score are incomplete.
        </p>}
        {unresolved.some(s => s.status === "missing") && <p className="mock-locked-note" role="status" style={{ margin: "8px 0" }}>
          Scoring data is missing for {listOf("missing")}, so those scores and the overall score cannot be shown.
        </p>}
        {testSession.shortfalls?.length > 0 && <p className="mock-locked-note" role="status" style={{ margin: "8px 0" }}>
          This paper was built with the development override and was incomplete, so this is not a real examination result.
        </p>}
        {timedOut && <p className="mock-locked-note" role="status" style={{ margin: "8px 0" }}>
          Time ran out before the test was submitted, so it was scored from the answers you submitted in time.
        </p>}
        <MetricStrip>
          <Metric label="Total marks" value={totalMarks.scored ? formatMarks(totalMarks) : null}
            hint={`from ${totalMarks.scored} scored ${totalMarks.scored === 1 ? "answer" : "answers"}`}/>
          <Metric label="Correct" value={counts.correct} hint="full marks"/>
          {counts.partial > 0 && <Metric label="Partly correct" value={counts.partial} hint="the marks they earned"/>}
          <Metric label="Incorrect" value={counts.incorrect} hint="no marks"/>
          <Metric label="Attempted" value={counts.attempted} hint={`of ${totalQuestions} questions`}/>
          <Metric label="Not attempted" value={counts.notAttempted} hint={counts.notAttempted ? "scored nothing" : "nothing skipped"}/>
        </MetricStrip>
      </div>
    </section>

    <div className="page-stack">
      <section>
        <SectionHeader label="Skill scores" title="Speaking, Writing, Reading and Listening"
          description="Each skill is scored 10–90 from what your answers earned, out of the questions it issued. Marks are your actual marks on the answered questions."/>
        <div className="mock-skill-grid">
          {skillCards.map(card => <SkillScoreCard key={card.section} {...card}/>)}
        </div>
      </section>

      <section className="panel">
        <SectionHeader label="Task level" title="Performance by task"/>
        <PerformanceTable
          columns={[
            { key: "section", label: "Skill", render: r => SECTION_LABELS[r.section] || titleCase(r.section) },
            { key: "task", label: "Task", render: r => <b>{r.label}</b> },
            { key: "issued", label: "Questions", align: "right", render: r => <span className="num-mono">{r.issued}</span> },
            { key: "attempted", label: "Attempted", align: "right", render: r => <span className="num-mono">{r.attempted}</span> },
            { key: "marks", label: "Marks", align: "right", render: r => <b className="num-mono">{formatMarks(r.marks)}</b> },
            { key: "percent", label: "%", align: "right", render: r => <span className="num-mono">{r.percent ?? "—"}</span> }
          ]}
          rows={taskRows}
          empty={<EmptyState title="Task breakdown is not available for this attempt"/>}
        />
      </section>

      <section className="panel">
        <SectionHeader label="Question level" title="Every answer in this attempt"
          description="Open Review to see your answer, the correct answer where there is one, and AI feedback where the task is AI-evaluated."/>
        <PerformanceTable
          columns={[
            { key: "section", label: "Skill", render: r => SECTION_LABELS[r.section] || titleCase(r.section) },
            { key: "task", label: "Task", render: r => taskNameFor(testSession.taskPlan, r.section, r.question?.type || r.type) },
            { key: "title", label: "Question", render: r => r.question?.title || "—" },
            { key: "score", label: "Mark", align: "right", render: r => {
                const o = outcome(r);
                return <b className="num-mono">{formatMarks(actualMarksOf(r, o))}</b>;
              } },
            { key: "status", label: "Result", render: r => {
                const o = outcome(r);
                if (o.state === "pending") return <span className="muted">Being evaluated</span>;
                if (o.state === "failed") return <span className="muted">Evaluation failed</span>;
                if (o.state === "unscored") return <span className="muted">Estimate only</span>;
                if (o.state !== "scored") return <span className="muted">Not scored</span>;
                return o.label === "correct" ? <span className="exam-mark is-full">Correct</span>
                  : o.label === "partial" ? <span className="exam-mark is-part">Partly correct</span>
                  : <span className="exam-mark is-none">Incorrect</span>;
              } },
            { key: "actions", label: "", align: "right", render: r => <span className="btn-group" style={{ justifyContent: "flex-end" }}>
                <Button variant="ghost" size="sm" onClick={() => setReviewing(reviewing?._id === r._id ? null : r)}
                  aria-expanded={reviewing?._id === r._id}>{reviewing?._id === r._id ? "Hide" : "Review"}</Button>
                {canShare(r) && <Button variant="ghost" size="sm" icon={<Share2/>} onClick={() => setSharing(r)}
                  aria-label={`Share your answer to ${r.question?.title || taskLabel(r.type)}`}>
                  {sharedIds.has(r._id) ? "Share again" : "Share"}
                </Button>}
              </span> }
          ]}
          rows={visibleRows.map((r, i) => ({ ...r, id: r._id || `${safeRowsPage}-${i}` }))}
          empty={<EmptyState title="No answers were submitted in this attempt"
            body="Questions that were never submitted score nothing."/>}
        />
        <Pager
          page={safeRowsPage}
          totalPages={rowsTotalPages}
          total={ordered.length}
          itemLabel={ordered.length === 1 ? "answer" : "answers"}
          onPrevious={() => setRowsPage(safeRowsPage - 1)}
          onNext={() => setRowsPage(safeRowsPage + 1)}
        />
        {reviewing && <div style={{ marginTop: 16 }}><MockResultRow r={reviewing}/></div>}
      </section>
    </div>

    <div className="task-actions">
      <ButtonLink variant="secondary" to="/history">View all attempts</ButtonLink>
      <Button variant="secondary" icon={<RotateCcw/>} onClick={onStartNew}>Back to mock tests</Button>
      <ButtonLink variant="primary" to="/dashboard">Back to Dashboard</ButtonLink>
    </div>
    {sharing && <ShareAnswerDialog submission={sharing} onShared={onShared} onClose={() => setSharing(null)}/>}
  </Page></>;
}

export default function CoreMock() {
  const currentUser = useCurrentUser();
  const fullAccess = isFullAccess(currentUser);
  const viewOnly = Boolean(currentUser?.viewOnly);
  const toast = useToast();

  const [plan, setPlan] = useState(null);
  const [planError, setPlanError] = useState("");
  // Bumped to re-read the mock list (after finishing an attempt, or a refused start).
  const [planVersion, setPlanVersion] = useState(0);
  const [session, setSession] = useState(null);
  const [idx, setIdx] = useState(0);
  const [answered, setAnswered] = useState({});
  const [saved, setSaved] = useState({});
  const [draftsLoaded, setDraftsLoaded] = useState(false);
  const [result, setResult] = useState(null);
  const [resultRows, setResultRows] = useState([]);
  const [timedOut, setTimedOut] = useState(false);
  const [starting, setStarting] = useState(false);
  const [finishing, setFinishing] = useState(false);
  // Set while finish() runs, so a second Finish (button, or the Listening time-out) cannot overlap it.
  const finishingRef = useRef(false);
  const finishAfterTimeUpRef = useRef(false);
  const [terminal, setTerminal] = useState(null);
  const [showConfirm, setShowConfirm] = useState(false);
  const [resuming, setResuming] = useState(true);
  const [politeAnnouncement, setPoliteAnnouncement] = useState("");
  const [assertiveAnnouncement, setAssertiveAnnouncement] = useState("");
  // The furthest question reached in this attempt. Questions can only be revisited up to it, and
  // only in Reading and Listening (FORWARD_ONLY_SECTIONS), so no section can be skipped ahead into.
  const [furthest, setFurthest] = useState(0);
  // Set while Next is submitting the current answer, so it cannot run twice.
  const [navigating, setNavigating] = useState(false);
  // The question (index) whose Next asked before leaving it unanswered; null when not asking.
  const [confirmSkipFrom, setConfirmSkipFrom] = useState(null);
  // What the current question needs done before Next moves on (registered by its task component).
  const nextRef = useRef(null);
  // Section timers (Reading / Summarize Spoken Text / rest of Listening): the time "now", refreshed
  // once a second while one of them is running, so the countdown and its expiry stay current.
  const [clock, setClock] = useState(() => Date.now());
  // Expiries already being handled in this tab ("<attempt>:<group>"), so each runs exactly once.
  const expiringRef = useRef(new Set());
  // The latest attempt state, for the expiry handler (it runs from an effect, after awaits).
  const latestRef = useRef({});
  // A Speaking question's own report of whether Next may be used right now (only while its recording
  // is running, or to resend a failed submit). Keyed by question, so it never carries over.
  const [speakingNext, setSpeakingNext] = useState({ questionId: null, allowed: false });
  // Read once, on the first render — before the unmount cleanup below can clear it.
  const lastResultIdRef = useRef(safeSession.getItem(LAST_RESULT_KEY));

  function showResult(d) {
    setResult(d.testSession);
    setResultRows(d.results || []);
    setTimedOut(Boolean(d.timedOut));
    // Kept for this tab only, so a refresh of the report re-opens it instead of losing it.
    safeSession.setItem(LAST_RESULT_KEY, String(d.testSession._id));
  }

  // Leaving the report (navigating elsewhere) forgets it; a refresh does not run this, so the
  // report survives a reload.
  useEffect(() => () => safeSession.removeItem(LAST_RESULT_KEY), []);

  // A failed evaluation is not the student's mistake, so it is not left as a gap: each FAILED answer
  // is re-evaluated through the existing retry route (POST /submissions/:id/retry-evaluation, which
  // only ever re-runs a FAILED evaluation and never a completed one) — once per answer per page view,
  // one at a time, so no evaluation is requested twice from here. The result is then read again, so
  // the scores reflect whatever the retries produced; anything still failed stays incomplete.
  const [retryingEvaluations, setRetryingEvaluations] = useState(0);
  const retriedRef = useRef(new Set());
  const resultRowsRef = useRef(resultRows);
  resultRowsRef.current = resultRows;
  // The attempt on screen now — a retry that finishes after the student has moved on changes nothing.
  const shownResultIdRef = useRef(null);
  shownResultIdRef.current = result?._id ? String(result._id) : null;
  // FAILED answers not yet retried — so one that only fails after a refresh (below) is retried too.
  const unretriedFailedKey = resultRows
    .filter(r => r?._id && r.evaluationStatus === "FAILED" && !retriedRef.current.has(String(r._id)))
    .map(r => String(r._id)).join(",");
  useEffect(() => {
    const attemptId = result?._id ? String(result._id) : null;
    if (!attemptId || viewOnly) return;
    const failed = resultRowsRef.current.filter(r => r?._id && r.evaluationStatus === "FAILED" && !retriedRef.current.has(String(r._id)));
    if (!failed.length) return;
    failed.forEach(r => retriedRef.current.add(String(r._id)));
    (async () => {
      setRetryingEvaluations(failed.length);
      for (const row of failed) {
        try { await api.retryEvaluation(row._id); } catch { /* still failed: shown as incomplete */ }
      }
      try {
        const fresh = await api.pteCoreMock.result(attemptId);
        if (shownResultIdRef.current === attemptId) setResultRows(fresh.results || []);
      } catch { /* keep what is shown */ }
      setRetryingEvaluations(0);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per failed answer; rows via ref
  }, [result?._id, viewOnly, unretriedFailedKey]);

  // Answers still being evaluated (PENDING / PROCESSING) are shown as pending, never as wrong; the
  // result is read again every 20 seconds while any remain (at most 15 times per attempt shown), so
  // a late evaluation updates the scores without a manual refresh. Reading the result never
  // re-submits or re-evaluates anything.
  const pendingCount = resultRows.filter(r => ["PENDING", "PROCESSING"].includes(r?.evaluationStatus)).length;
  const pendingPollsRef = useRef({ attemptId: null, count: 0 });
  useEffect(() => {
    const attemptId = result?._id ? String(result._id) : null;
    if (!attemptId || !pendingCount) return undefined;
    if (pendingPollsRef.current.attemptId !== attemptId) pendingPollsRef.current = { attemptId, count: 0 };
    if (pendingPollsRef.current.count >= PENDING_RESULT_MAX_POLLS) return undefined;
    const timer = setTimeout(async () => {
      pendingPollsRef.current.count += 1;
      try {
        const fresh = await api.pteCoreMock.result(attemptId);
        if (shownResultIdRef.current === attemptId) setResultRows(fresh.results || []);
      } catch {
        // Keep what is shown, and try again on the next round (still bounded by the count above).
        if (shownResultIdRef.current === attemptId) setResultRows(rows => rows.slice());
      }
    }, PENDING_RESULT_POLL_MS);
    return () => clearTimeout(timer);
  }, [result?._id, pendingCount, resultRows]);

  useEffect(() => {
    let cancelled = false;
    api.pteCoreMock.plan()
      .then(d => { if (!cancelled) { setPlan(d); setPlanError(""); } })
      .catch(e => { if (!cancelled) setPlanError(e.message || "The mock test could not be loaded."); });
    return () => { cancelled = true; };
  }, [planVersion]);

  // Resume an attempt in progress (same questions, answers so far), or re-open the report this tab
  // just finished. There is no overall time limit, so nothing here scores an attempt automatically.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const d = await api.pteCoreMock.active();
        if (cancelled) return;
        if (d?.testSession) {
          setSession({ testSession: d.testSession, questions: d.questions || [] });
          const position = new Map((d.questions || []).map((q, i) => [String(q._id), i]));
          const restored = {};
          for (const submission of d.submissions || []) {
            const at = position.get(String(submission.question?._id || submission.question || ""));
            if (at !== undefined) restored[at] = submission;
          }
          setAnswered(restored);
          setPoliteAnnouncement("Resuming your mock test where you left off.");
          return;
        }
        const lastId = lastResultIdRef.current;
        if (lastId) {
          const last = await api.pteCoreMock.result(lastId);
          if (!cancelled) showResult(last);
        }
      } catch {
        // Nothing to resume or re-open; the start screen is always a safe fallback.
      } finally {
        if (!cancelled) setResuming(false);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // `starting` holds the number of the mock being started (false when none), so only that row's
  // button shows its loading state.
  async function start(mockNumber) {
    setStarting(mockNumber);
    try {
      const d = await api.pteCoreMock.start(mockNumber);
      setResult(null); setResultRows([]); setTimedOut(false);
      setSession(d); setIdx(0); setFurthest(0); setAnswered({}); setTerminal(null);
      setPoliteAnnouncement(""); setAssertiveAnnouncement("");
    } catch (e) {
      toast.error(e.message);
      // The mocks' availability may have changed (e.g. a question was deactivated): show it.
      setPlanVersion(v => v + 1);
    } finally {
      setStarting(false);
    }
  }

  function startOver() {
    safeSession.removeItem(LAST_RESULT_KEY);
    setResult(null); setResultRows([]); setTimedOut(false); setSession(null); setTerminal(null);
    setIdx(0); setFurthest(0); setAnswered({}); setSaved({}); setDraftsLoaded(false);
    // Back on the list: refresh it so the attempt just finished is counted.
    setPlanVersion(v => v + 1);
  }

  // Drafts and position survive a refresh, keyed per attempt (same approach as the original mock).
  const sessionId = session?.testSession?._id;
  const draftKey = sessionId ? `pte_core_mock_drafts_${sessionId}` : null;
  const idxKey = sessionId ? `pte_core_mock_idx_${sessionId}` : null;
  const furthestKey = sessionId ? `pte_core_mock_furthest_${sessionId}` : null;

  // The furthest question reached survives a refresh, like the position and the drafts.
  useEffect(() => {
    if (!furthestKey) return;
    const stored = Number(safeLocal.getItem(furthestKey));
    if (Number.isInteger(stored) && stored >= 0) setFurthest(f => Math.max(f, stored));
  }, [furthestKey]);

  useEffect(() => {
    if (!sessionId) return;
    setFurthest(f => Math.max(f, idx));
  }, [sessionId, idx]);

  useEffect(() => {
    if (!furthestKey || !draftsLoaded) return;
    safeLocal.setItem(furthestKey, String(furthest));
  }, [furthestKey, draftsLoaded, furthest]);

  // ---- Section timers: Reading 30 min, Summarize Spoken Text 10 min, rest of Listening 23 min ------

  /** One section timer's state, from its stored deadline (null endsAt: not started yet). */
  function sectionTimer(group) {
    const stored = sessionId ? readQuestionTimer(sessionId, timerKey(group)) : {};
    const endsAt = stored.endsAt || null;
    return {
      endsAt,
      remainingMs: endsAt ? Math.max(0, endsAt - clock) : null,
      expired: Boolean(endsAt) && clock >= endsAt,
      // Locked only once its expiry has been handled below, so the question on screen can still
      // submit its answer at the moment the time runs out.
      locked: Boolean(stored.handled)
    };
  }
  const currentQuestion = session?.questions?.[Math.min(idx, Math.max(0, (session?.questions?.length || 1) - 1))];
  const currentGroup = timerGroupOf(currentQuestion);
  const sectionTimersRunning = SECTION_TIMER_GROUPS.some(group => {
    const timer = sectionTimer(group);
    return timer.endsAt && !timer.locked;
  });

  // A timer starts the first time a question of its group is shown — once; never restarted.
  useEffect(() => {
    if (!sessionId || !currentGroup || viewOnly || result || terminal) return;
    if (!readQuestionTimer(sessionId, timerKey(currentGroup)).endsAt) {
      writeQuestionTimer(sessionId, timerKey(currentGroup), { endsAt: Date.now() + SECTION_TIMER_SECONDS[currentGroup] * 1000 });
    }
    setClock(Date.now());
  }, [sessionId, currentGroup, viewOnly, result, terminal]);

  // The countdown: only while a section timer is running.
  useEffect(() => {
    if (!sessionId || result || terminal || !sectionTimersRunning) return undefined;
    const id = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(id);
  }, [sessionId, result, terminal, sectionTimersRunning]);

  // When a timer runs out — now, or while the page was closed (handled on the next load):
  //   1. the question on screen, if it belongs to that timer, does what Next does: submits a complete
  //      answer, keeps a partial one as a saved draft, sends nothing for an untouched one;
  //   2. every other question of that timer that is not submitted: a complete saved draft is
  //      submitted (same api.submit, same fields as its task's Submit); partial drafts stay drafts;
  //      untouched questions send nothing; submitted answers are left as they are;
  //   3. the timer's questions are locked (read-only, still viewable);
  //   4. Reading moves on to Listening; the rest of Listening finishes the test. Summarize Spoken
  //      Text is only locked.
  async function handleSectionExpiry(group) {
    const { session: current, idx: at } = latestRef.current;
    const questions = current?.testSession?._id === sessionId ? current.questions : null;
    if (!questions?.length) return;
    const label = group === "reading" ? "Reading" : group === "sst" ? "Summarize Spoken Text" : "Listening";
    setAssertiveAnnouncement(`Time is up for ${label}.`);
    const onScreen = Math.min(at, questions.length - 1);
    const onScreenHandled = timerGroupOf(questions[onScreen]) === group && Boolean(nextRef.current);
    if (onScreenHandled) {
      try { await nextRef.current(); } catch { /* the saved drafts below are still handled */ }
    }
    await submitSavedDrafts(questions, sessionId, i => i !== onScreen && timerGroupOf(questions[i]) === group);
    writeQuestionTimer(sessionId, timerKey(group), { handled: true });
    setClock(Date.now());
    toast.error(`Time is up for ${label}. Your answers were kept and ${group === "sst" ? "this question is" : "these questions are"} now read-only.`);
    if (group === "reading") {
      const now = latestRef.current.idx;
      if (timerGroupOf(questions[Math.min(now, questions.length - 1)]) === "reading") {
        const firstListening = questions.findIndex(q => q.section === "listening");
        if (firstListening >= 0) setIdx(firstListening);
      }
    } else if (group === "listening") {
      // Time is over, so the test finishes whatever happens; the question on screen was already
      // handled above when it belongs to this timer.
      await latestRef.current.finish?.({ timeUp: true, onScreenHandled });
    }
  }

  // Submits every complete saved draft (same api.submit and fields as its task's own submit) for the
  // questions `include` accepts that are not yet submitted. Partly completed drafts stay drafts and
  // untouched questions send nothing. Returns how many complete drafts could NOT be submitted.
  async function submitSavedDrafts(questions, forSession, include) {
    let failed = 0;
    for (let i = 0; i < questions.length; i++) {
      if (!include(i) || latestRef.current.answered?.[i]) continue;
      const draft = latestRef.current.saved?.[i];
      const form = draft ? mockDraftSubmission(questions[i], draft.answer, forSession) : null;
      if (!form) continue;
      try {
        const d = await api.submit(form);
        setAnswered(a => ({ ...a, [i]: d.submission }));
        setSaved(drafts => { if (!(i in drafts)) return drafts; const next = { ...drafts }; delete next[i]; return next; });
      } catch (e) {
        // Already submitted (e.g. from another tab): nothing more to do. Anything else stays a draft.
        if (e.code !== "DUPLICATE_SUBMISSION") {
          failed += 1;
          toast.error(e.message || "A saved answer could not be submitted.");
        }
      }
    }
    return failed;
  }

  // The question on screen does what its Next does (submit a complete answer, keep a partial one as a
  // draft, send nothing for an untouched one), with `finishing` so a Speaking question still in
  // preparation is simply left. A task that is mid-submit or still finalizing a recording answers
  // "busy": wait and ask again, for up to about 10 seconds. True when nothing on screen is left unsent.
  async function sendOnScreenAnswer() {
    for (let attempt = 0; attempt < 10; attempt++) {
      const handler = nextRef.current;
      if (!handler) return true;
      let outcome;
      try { outcome = await handler({ finishing: true }); } catch { outcome = false; }
      // "confirm-unanswered": a Writing question with nothing written — nothing to send.
      if (outcome === true || outcome === "confirm-unanswered") return true;
      if (outcome !== "busy") return false;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    return false;
  }

  useEffect(() => {
    if (!sessionId || !draftsLoaded || result || terminal || viewOnly) return;
    for (const group of SECTION_TIMER_GROUPS) {
      const timer = sectionTimer(group);
      const key = `${sessionId}:${group}`;
      if (!timer.expired || timer.locked || expiringRef.current.has(key)) continue;
      expiringRef.current.add(key);
      handleSectionExpiry(group);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- driven by the clock
  }, [clock, sessionId, draftsLoaded, result, terminal, viewOnly]);

  useEffect(() => {
    if (!draftKey) return;
    try {
      const stored = JSON.parse(safeLocal.getItem(draftKey) || "{}");
      if (stored && typeof stored === "object") setSaved(stored);
    } catch {
      safeLocal.removeItem(draftKey);
    } finally {
      setDraftsLoaded(true);
    }
  }, [draftKey]);

  useEffect(() => {
    if (!idxKey) return;
    const raw = safeLocal.getItem(idxKey);
    if (raw === null || raw === "") return;
    const stored = Number(raw);
    if (Number.isInteger(stored) && stored >= 0 && stored < (session?.questions?.length || 0)) setIdx(stored);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idxKey]);

  useEffect(() => {
    if (!idxKey || !draftsLoaded) return;
    safeLocal.setItem(idxKey, String(idx));
  }, [idxKey, draftsLoaded, idx]);

  useEffect(() => {
    if (!draftKey || !draftsLoaded) return;
    if (Object.keys(saved).length) safeLocal.setItem(draftKey, JSON.stringify(saved));
    else safeLocal.removeItem(draftKey);
  }, [draftKey, draftsLoaded, saved]);

  // Finish Test never drops an answer silently. Before the attempt is completed:
  //   1. the question on screen is sent as its Next would send it (a Speaking recording is stopped,
  //      collected and submitted; a complete answer is submitted; a partial one is kept as a draft);
  //   2. every complete saved draft is submitted; partly completed drafts are not (as at a time-out).
  // If something complete could not be sent, the test is NOT completed (unless its time is over) and
  // the student is told, so Finish Test can simply be pressed again.
  async function finish({ timeUp = false, onScreenHandled = false } = {}) {
    if (!session) return;
    if (finishingRef.current) {
      // A time-out during a Finish the student started: runs once that one ends, if it did not finish.
      if (timeUp) finishAfterTimeUpRef.current = true;
      return;
    }
    finishingRef.current = true;
    let completed = false;
    const forSession = session.testSession._id;
    const questions = session.questions || [];
    const onScreen = Math.min(latestRef.current.idx ?? 0, questions.length - 1);
    setFinishing(true); setPoliteAnnouncement("Finishing your test…");
    try {
      // The on-screen question is left to its own task whenever one is listening on Next; its saved
      // draft (if any) is what that task just sent or kept, so it is not sent a second time below.
      const onScreenOwnedByTask = onScreenHandled || Boolean(nextRef.current);
      const sent = onScreenHandled ? true : await sendOnScreenAnswer();
      const draftsFailed = await submitSavedDrafts(questions, forSession, i => !(onScreenOwnedByTask && i === onScreen));
      if (!timeUp && (!sent || draftsFailed > 0)) {
        toast.error(!sent
          ? "The answer to the question on screen could not be submitted yet, so the test was not finished. Check it, then press Finish Test again."
          : "Some saved answers could not be submitted, so the test was not finished. Press Finish Test again.");
        setPoliteAnnouncement("The test was not finished.");
        return;
      }
      const d = await api.pteCoreMock.complete(forSession);
      completed = true;
      showResult(d);
      if (draftKey) safeLocal.removeItem(draftKey);
      if (idxKey) safeLocal.removeItem(idxKey);
      if (furthestKey) safeLocal.removeItem(furthestKey);
      clearMockTimers(session.testSession._id);
      setSaved({});
      setPoliteAnnouncement("Your mock test has been completed and scored.");
    } catch (e) {
      if (e.code === "SESSION_ALREADY_COMPLETED") {
        // Finished in another tab: show that report rather than an error.
        try { showResult(await api.pteCoreMock.result(session.testSession._id)); }
        catch { setTerminal("ALREADY_COMPLETED"); }
      } else if (e.code === "SESSION_ABANDONED") {
        setTerminal("ABANDONED");
      } else {
        toast.error(e.message);
      }
    } finally {
      finishingRef.current = false;
      setFinishing(false);
      const timeUpWaiting = finishAfterTimeUpRef.current;
      finishAfterTimeUpRef.current = false;
      if (timeUpWaiting && !completed) {
        setTimeout(() => latestRef.current.finish?.({ timeUp: true, onScreenHandled: true }), 0);
      }
    }
  }

  // No overall countdown: the mock has no overall time limit, and nothing ends or submits the whole
  // test for running out of time. Timing is per question (Speaking and Writing, mockTimers.js) and
  // per section (Reading, Listening — the section timers above).

  // The latest values for handleSectionExpiry, which continues after awaits.
  latestRef.current = { session, idx, answered, saved, finish };

  // Each question's place within its own task ("Read Aloud 3 of 7").
  const taskPositions = useMemo(() => {
    const counts = new Map();
    return (session?.questions || []).map(q => {
      const key = `${q.section}:${q.type}`;
      const n = (counts.get(key) || 0) + 1;
      counts.set(key, n);
      return n;
    });
  }, [session?.questions]);

  const liveRegions = <>
    <div aria-live="polite" className="sr-only">{politeAnnouncement}</div>
    <div aria-live="assertive" className="sr-only">{assertiveAnnouncement}</div>
  </>;

  if (result) {
    return <CoreMockResult testSession={result} rows={resultRows} timedOut={timedOut} onStartNew={startOver} liveRegions={liveRegions} retrying={retryingEvaluations}/>;
  }

  if (terminal) {
    const messages = {
      ALREADY_COMPLETED: ["This Test Was Already Completed", "This mock attempt has already been submitted and scored."],
      ABANDONED: ["This Attempt Was Replaced", "A newer mock attempt was started, so this one can no longer be submitted."]
    };
    const [heading, body] = messages[terminal] || messages.ALREADY_COMPLETED;
    return <>{liveRegions}<Page title="PTE Core Mock Test" subtitle="A full four-skill PTE Core examination.">
      <div className="mock-card panel mock-terminal">
        <div className="mock-icon-badge tone-success"><CheckCircle2 size={30}/></div>
        <h2>{heading}</h2>
        <p>{body}</p>
        <ButtonLink variant="primary" to="/history">View History</ButtonLink>
      </div>
    </Page></>;
  }

  if (resuming && !session) {
    return <>{liveRegions}<Page title="PTE Core Mock Test" subtitle="A full four-skill PTE Core examination.">
      <div className="mock-card panel"><p className="muted">Checking for a test in progress…</p></div>
    </Page></>;
  }

  if (!session) {
    const canStart = fullAccess && !viewOnly;
    const mocks = plan?.mocks || [];
    return <>{liveRegions}<Page title="PTE Core Mock Tests" subtitle="Five full four-skill PTE Core examinations, each with one overall result.">
      {/* One box: what the mocks are, then the list to start one from. */}
      <div className="mock-card mock-card--with-list panel">
        <div className="mock-icon-badge"><Trophy size={30}/></div>
        <h2>Full PTE Core Mock Tests</h2>
        <p>{mocks.length || 5} mock tests, each covering Speaking, Writing, Reading and Listening in one timed sitting
          {plan ? ` (${plan.questionsPerMock ?? plan.maxQuestions} questions each)` : ""}, scored from your actual answers.</p>
        <div className="mock-section-chips">
          {SECTION_ORDER.map(s => {
            const Icon = SECTION_ICONS[s];
            const lock = lockReason(currentUser, s);
            return <span className={lock ? "mock-section-chip is-locked" : "mock-section-chip"} key={s} title={lock?.label}>
              {lock ? <Lock size={14} aria-hidden="true"/> : Icon && <Icon size={14}/>} {SECTION_LABELS[s]}
            </span>;
          })}
        </div>
        {!fullAccess && (
          <p className="mock-locked-note" role="status">
            Mock tests need all four sections active. Missing:{" "}
            {SECTION_ORDER.filter(s => lockReason(currentUser, s))
              .map(s => `${SECTION_LABELS[s]} (${lockReason(currentUser, s).label.toLowerCase()})`)
              .join(", ")}. Contact the administrator to add them.
          </p>
        )}
        {viewOnly && <p className="mock-locked-note" role="status">Student view is read-only — a mock test cannot be started from here.</p>}
        {planError && <p className="mock-locked-note" role="alert">{planError}</p>}
        {plan && <div className="mock-card__list">
          <SectionHeader label="Mock tests" title="Choose a mock test"
            description="Start any mock. Re-attempting a mock gives you exactly the same questions again."/>
          <PerformanceTable
            columns={[
              { key: "number", label: "Mock", render: m => <b>Mock Test {m.number}</b> },
              { key: "questions", label: "Questions", align: "right", render: m => <span className="num-mono">
                  {m.totalQuestions ?? plan.questionsPerMock}</span> },
              { key: "status", label: "Status", render: m => m.ready
                  ? (m.attempts ? <span className="exam-mark is-full">Attempted</span> : <span className="muted">Not attempted</span>)
                  : <span className="exam-mark is-none" title={(m.shortfalls || [])
                      .map(s => `${s.label} (${SECTION_LABELS[s.section] || s.section}): ${s.available} of ${s.required}`).join("; ")
                      || "Not enough active questions"}>Not enough questions</span> },
              { key: "attempts", label: "Attempts", align: "right", render: m => <span className="num-mono">{m.attempts}</span> },
              { key: "last", label: "Last score", align: "right", render: m => m.lastResult
                  ? <span className="num-mono">{formatRaw(m.lastResult.totalScore, m.lastResult.totalMaxScore)}</span>
                  : <span className="muted">—</span> },
              { key: "action", label: "", align: "right", render: m => (
                  <Button variant={m.attempts ? "secondary" : "primary"} size="sm" icon={m.attempts ? <RotateCcw/> : <Play/>}
                    loading={starting === m.number} loadingLabel="Preparing..."
                    onClick={() => start(m.number)}
                    disabled={!canStart || !m.ready || (starting !== false && starting !== m.number)}>
                    {m.attempts ? "Re-attempt" : "Start"}
                  </Button>
                ) }
            ]}
            rows={mocks.map(m => ({ ...m, id: `mock-${m.number}` }))}
          />
        </div>}
        <NavLink className="link mock-card__history" to="/history">See your previous attempts</NavLink>
      </div>
    </Page></>;
  }

  const total = session.questions.length;
  const safeIdx = Math.min(idx, Math.max(0, total - 1));
  const q = session.questions[safeIdx];
  if (!q) {
    return <Page title="PTE Core Mock Test"><div className="mock-card panel"><p className="muted">This attempt has no questions.</p></div></Page>;
  }
  const isLast = safeIdx === total - 1;
  const taskPlan = session.testSession.taskPlan || [];
  const thisTask = taskPlan.find(t => t.section === q.section && t.type === q.type);
  const answeredCount = Object.keys(answered).length;
  const unansweredCount = total - answeredCount;
  function onAnswered(submission) {
    setAnswered(a => ({ ...a, [safeIdx]: submission }));
    setSaved(d => { if (!(safeIdx in d)) return d; const next = { ...d }; delete next[safeIdx]; return next; });
  }
  function onSaveDraft(draft) { setSaved(d => ({ ...d, [safeIdx]: draft })); }

  // Where the student may go other than by Next. Never out of (or back into) Speaking or Writing,
  // and never beyond the furthest question reached, so no section can be skipped ahead into.
  const questions = session.questions;
  function canGoTo(target) {
    if (target === safeIdx) return true;
    if (target < 0 || target >= total || target > furthest) return false;
    return !FORWARD_ONLY_SECTIONS.has(q.section) && !FORWARD_ONLY_SECTIONS.has(questions[target]?.section);
  }
  function goTo(target) { if (canGoTo(target)) setIdx(target); }

  // Next: the current question first submits a complete answer (or keeps a partial one as a saved
  // draft) and the test moves on only once that has gone through. A Speaking question cannot be cut
  // short; a Writing question left empty asks first, since it cannot be returned to.
  async function goNext() {
    if (navigating || isLast) return;
    const from = safeIdx;
    setNavigating(true);
    try {
      const outcome = nextRef.current ? await nextRef.current() : true;
      if (outcome === "confirm-unanswered") setConfirmSkipFrom(from);
      // Only if the student is still on that question (a timed question may already have moved on).
      else if (outcome === true) setIdx(current => (current === from ? from + 1 : current));
    } finally {
      setNavigating(false);
    }
  }

  // A timed Speaking or Writing question has finished (answer submitted, or none given): move on.
  // Keyed to the question that finished, so a late report can never move the student twice.
  function onTimedComplete(questionId) {
    setIdx(current => {
      const at = Math.min(current, total - 1);
      if (String(questions[at]?._id) !== String(questionId)) return current;
      return at < total - 1 ? at + 1 : at;
    });
  }

  // Finish Test submits the question on screen and every COMPLETE saved answer itself (finish());
  // only partly completed saved answers are left unsubmitted, and those are what the dialog warns of.
  const partialSavedCount = Object.keys(saved)
    .filter(key => !answered[key] && Number(key) !== safeIdx)
    .filter(key => !mockDraftSubmission(questions[key], saved[key]?.answer, session.testSession._id))
    .length;
  const confirmTitle = partialSavedCount > 0
    ? "You have partly completed answers"
    : unansweredCount > 0 ? "Submit with questions unanswered?" : "Submit your test?";
  const confirmMessage = partialSavedCount > 0
    ? `${partialSavedCount} saved ${partialSavedCount === 1 ? "answer is" : "answers are"} only partly completed, `
      + "so it cannot be submitted and will score nothing. Complete answers, and the question on screen, are submitted when you finish. "
      + `You have attempted ${answeredCount} of ${total} questions. Go back and complete them, or finish anyway?`
    : unansweredCount > 0
    ? `You have attempted ${answeredCount} of ${total} questions. `
      + `${unansweredCount} ${unansweredCount === 1 ? "question" : "questions"} will be left unanswered and score nothing. `
      + "Are you sure you want to submit?"
    : `You have attempted all ${total} questions. Are you sure you want to submit? You cannot return to this attempt afterwards.`;

  const sharedProps = { question: q, testSessionId: session.testSession._id, onAnswered, existingResult: answered[safeIdx], mockNextRef: nextRef };
  // Speaking (30 s preparation + 30 s recording) and Writing (10 minutes) are timed per question.
  const timedProps = { timedMock: true, onTimedComplete };
  // Speaking: Next is disabled during the prompt audio and preparation, and until this very
  // question reports that its recording is running (practice/Speaking.jsx, onMockNextAllowed).
  function onMockNextAllowed(questionId, allowed) {
    setSpeakingNext(current => (current.questionId === questionId && current.allowed === allowed
      ? current : { questionId, allowed }));
  }
  const speakingNextBlocked = q.section === "speaking"
    && !(String(speakingNext.questionId) === String(q._id) && speakingNext.allowed);
  // The PTE task this question belongs to, from the attempt's own plan — the same name the progress
  // chip and the results use — shown above the question.
  const taskName = thisTask?.label || taskLabel(q.type);
  // This question's section timer (Reading, Summarize Spoken Text, or the rest of Listening).
  const qTimerGroup = timerGroupOf(q);
  const qTimer = qTimerGroup ? sectionTimer(qTimerGroup) : null;

  return <>{liveRegions}<Page title={session.testSession.mockNumber ? `Mock Test ${session.testSession.mockNumber}` : "PTE Core Mock Test"} subtitle="Speaking → Writing → Reading → Listening, one overall result.">
    <ShortfallNote shortfalls={session.testSession.shortfalls} override/>
    <div className="mock-progress-bar">
      <span>Question {safeIdx + 1} of {total}</span>
      <span className="chip">{SECTION_LABELS[q.section] || q.section}</span>
      <span className="chip">{thisTask?.label || taskLabel(q.type)}{thisTask ? ` · ${taskPositions[safeIdx]} of ${thisTask.issued}` : ""}</span>
      <div className="mock-progress-bar__end">
        {/* Reading / Listening: the running section timer (the existing Time Remaining display). */}
        {qTimerGroup && <MockTimer remainingMs={qTimer.remainingMs ?? SECTION_TIMER_SECONDS[qTimerGroup] * 1000}/>}
        <Button variant={isLast ? "primary" : "tertiary"} size="sm" icon={<Flag/>}
          loading={finishing} loadingLabel="Finishing..." onClick={() => setShowConfirm(true)} disabled={viewOnly}>Finish Test</Button>
      </div>
    </div>
    <div className="mock-progress-track" role="progressbar" aria-valuenow={safeIdx + 1} aria-valuemin={1} aria-valuemax={total} aria-valuetext={`Question ${safeIdx + 1} of ${total}`}>
      <div className="mock-progress-fill" style={{ width: `${((safeIdx + 1) / total) * 100}%` }}/>
    </div>
    <div className="mock-layout">
      <div className="mock-layout__main">
        {/* The task name, above the question itself (which keeps its own title inside the panel). */}
        <h2 className="mock-task-name">{taskName}</h2>
        {qTimer?.locked && <p className="mock-locked-note" role="status" style={{ maxWidth: "none", margin: 0 }}>
          Time is up for this {qTimerGroup === "sst" ? "question" : "section"}. It is read-only now: you can view it, but it cannot be changed or submitted.
        </p>}
        <TaskRail taskPanels={false}>
          {/* The same component practice renders for each task, keyed per question so no answer or
              result carries over from one question to the next. `type` is the question's real type,
              so each answer is filed under its task. */}
          {draftsLoaded && <>
            {q.section === "speaking" && <SpeakingTaskModule {...sharedProps} {...timedProps} onMockNextAllowed={onMockNextAllowed} key={q._id} type={q.type}/>}
            {q.section === "writing" && <WritingTaskModule {...sharedProps} {...timedProps} key={q._id} type={q.type} savedDraft={saved[safeIdx]} onSaveDraft={onSaveDraft}/>}
            {q.section === "reading" && <ReadingTask {...sharedProps} key={q._id} savedDraft={saved[safeIdx]} onSaveDraft={onSaveDraft} mockLocked={Boolean(qTimer?.locked)}/>}
            {q.section === "listening" && <ListeningTask {...sharedProps} key={q._id} savedDraft={saved[safeIdx]} onSaveDraft={onSaveDraft} mockLocked={Boolean(qTimer?.locked)}/>}
          </>}
        </TaskRail>
        <div className="mock-nav btn-group" role="group" aria-label="Test navigation">
          <NavButton direction="previous" disabled={safeIdx === 0 || !canGoTo(safeIdx - 1)} onClick={() => goTo(safeIdx - 1)}>Previous</NavButton>
          {!isLast && <NavButton direction="next" disabled={navigating || speakingNextBlocked} onClick={goNext}>Next</NavButton>}
        </div>
      </div>
      <MockQuestionNav questions={session.questions} idx={safeIdx} answered={answered} saved={saved} onJump={goTo} canJump={canGoTo}/>
    </div>
    <ConfirmDialog open={showConfirm} title={confirmTitle} message={confirmMessage} confirmLabel="Finish Test" busy={finishing}
      onConfirm={() => { setShowConfirm(false); finish(); }} onCancel={() => setShowConfirm(false)}/>
    <ConfirmDialog open={confirmSkipFrom !== null} title="Leave this question unanswered?"
      message="You have not written an answer for this question. Writing questions cannot be returned to, so it will score nothing. Move on anyway?"
      confirmLabel="Move On"
      onConfirm={() => { const from = confirmSkipFrom; setConfirmSkipFrom(null); setIdx(current => (current === from ? from + 1 : current)); }}
      onCancel={() => setConfirmSkipFrom(null)}/>
  </Page></>;
}
