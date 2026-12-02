import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { NavLink } from "react-router-dom";
import { AlertCircle, BookOpen, CheckCircle2, Clock3, Flag, Headphones, Lock, Mic, PenLine, Play, RotateCcw, Share2, Trophy } from "lucide-react";
import { api } from "../api.js";
import { Page, Pager } from "../components/common.jsx";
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

// PTE Core Mock Test — one timed, four-skill examination (Speaking -> Listening -> Writing ->
// Reading) built server-side from server/src/pteCoreMockPlan.js. It replaces the original mock's
// page at /mock. Every question is rendered by the SAME component practice uses for that task, in
// its mock mode (testSessionId set: closed-book, one attempt, no verdict until the end), exactly as
// the original mock did. Timer, question overview and finish confirmation are the original mock's
// own components. Scoring is the server's: each answer marked 1 / 0.5 / 0 by the existing rule.

const SECTION_ORDER = ["speaking", "listening", "writing", "reading"];
const SECTION_ICONS = { speaking: Mic, writing: PenLine, reading: BookOpen, listening: Headphones };
const RESULT_ROWS_PER_PAGE = 10;
const LAST_RESULT_KEY = "pte_core_mock_last_result";

/** "Read Aloud", from the session's own issued plan, falling back to the generic label. */
function taskNameFor(taskPlan, section, type) {
  return (taskPlan || []).find(t => t.section === section && t.type === type)?.label || taskLabel(type);
}

function clampPercent(score, max) {
  return max ? Math.min(100, Math.max(0, Math.round((score / max) * 100))) : null;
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

function CoreMockResult({ testSession, rows, timedOut, onStartNew, liveRegions }) {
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

  const marksEarned = Number(testSession.totalScore ?? 0);
  const marksAvailable = Number(testSession.totalMaxScore ?? 0);
  const totalQuestions = testSession.totalQuestions ?? marksAvailable;
  const correct = rows.filter(r => r.mark === 1).length;
  const partial = rows.filter(r => r.mark === 0.5).length;
  const incorrect = rows.filter(r => !r.mark).length;
  const notEvaluated = rows.filter(r => r.evaluationStatus && r.evaluationStatus !== "COMPLETED").length;
  const notAttempted = Math.max(0, totalQuestions - rows.length);

  const sectionRows = SECTION_ORDER.map(section => {
    const s = (testSession.sectionScores || []).find(x => x.section === section);
    return s ? { ...s, percent: clampPercent(s.score, s.maxScore) } : null;
  }).filter(Boolean);

  const taskRows = (testSession.taskPlan || []).map(task => {
    const taskAnswers = rows.filter(r => r.section === task.section && (r.question?.type || r.type) === task.type);
    const marks = taskAnswers.reduce((a, r) => a + (r.mark || 0), 0);
    return {
      id: `${task.section}-${task.type}`,
      ...task,
      attempted: taskAnswers.length,
      marks,
      percent: clampPercent(marks, task.issued)
    };
  });

  const rowsTotalPages = Math.max(1, Math.ceil(ordered.length / RESULT_ROWS_PER_PAGE));
  const safeRowsPage = Math.min(rowsPage, rowsTotalPages);
  const visibleRows = ordered.slice((safeRowsPage - 1) * RESULT_ROWS_PER_PAGE, safeRowsPage * RESULT_ROWS_PER_PAGE);
  const canShare = r => r.section === "speaking" && r.evaluationStatus === "COMPLETED" && r.hasAudio;

  return <>{liveRegions}<Page title={`${testSession.mockNumber ? `Mock Test ${testSession.mockNumber}` : "PTE Core Mock Test"} Complete`} subtitle="Your full four-skill examination report.">
    <section className="exam-report__hero">
      <ScoreRing value={marksEarned} max={marksAvailable || totalQuestions} size={184} caption="Marks" round={false}/>
      <div className="exam-report__summary">
        <h2>Overall Practice Score</h2>
        <p className="muted">
          {formatRaw(marksEarned, marksAvailable)} marks ({clampPercent(marksEarned, marksAvailable) ?? 0}%) across all four skills.
          Based on your actual answers — a practice score, not an official Pearson PTE score.
        </p>
        {testSession.shortfalls?.length > 0 && <p className="mock-locked-note" role="status" style={{ margin: "8px 0" }}>
          This paper was built with the development override and was incomplete, so this is not a real examination result.
        </p>}
        {timedOut && <p className="mock-locked-note" role="status" style={{ margin: "8px 0" }}>
          Time ran out before the test was submitted, so it was scored from the answers you submitted in time.
        </p>}
        {notEvaluated > 0 && <p className="mock-locked-note" role="status" style={{ margin: "8px 0" }}>
          {notEvaluated} {notEvaluated === 1 ? "answer" : "answers"} could not be evaluated and scored no marks.
        </p>}
        <MetricStrip>
          <Metric label="Correct" value={correct} hint="1 mark each"/>
          {partial > 0 && <Metric label="Partly correct" value={partial} hint="half a mark each"/>}
          <Metric label="Incorrect" value={incorrect} hint="no marks"/>
          <Metric label="Attempted" value={rows.length} hint={`of ${totalQuestions} questions`}/>
          <Metric label="Not attempted" value={notAttempted} hint={notAttempted ? "scored nothing" : "nothing skipped"}/>
        </MetricStrip>
      </div>
    </section>

    <div className="page-stack">
      <section className="panel">
        <SectionHeader label="Skill scores" title="Speaking, Listening, Writing and Reading"
          description="Each skill is marked out of the questions it issued — one mark per question."/>
        <div className="skill-spectrum">
          {sectionRows.map(row => (
            <div className="skill-row" key={row.section} data-section={row.section}>
              <span className="skill-row__name">{SECTION_LABELS[row.section] || titleCase(row.section)}</span>
              <span className="skill-row__track">
                {row.percent !== null && <span className="skill-row__fill" style={{ width: `${row.percent}%` }}/>}
              </span>
              <span className="skill-row__value num-mono">{row.percent ?? "—"}</span>
              <span className="skill-row__meta num-mono">{formatRaw(row.score, row.maxScore)}</span>
            </div>
          ))}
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
            { key: "marks", label: "Marks", align: "right", render: r => <b className="num-mono">{formatRaw(r.marks, r.issued)}</b> },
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
            { key: "score", label: "Mark", align: "right", render: r => <b className="num-mono">{r.mark ?? 0}/1</b> },
            { key: "status", label: "Result", render: r => r.evaluationStatus && r.evaluationStatus !== "COMPLETED"
                ? <span className="muted">{titleCase(r.evaluationStatus)}</span>
                : r.mark === 1 ? <span className="exam-mark is-full">Correct</span>
                : r.mark === 0.5 ? <span className="exam-mark is-part">Partly correct</span>
                : <span className="exam-mark is-none">Incorrect</span> },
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
  const [remainingMs, setRemainingMs] = useState(null);
  const [timeUp, setTimeUp] = useState(false);
  const [terminal, setTerminal] = useState(null);
  const [showConfirm, setShowConfirm] = useState(false);
  const [resuming, setResuming] = useState(true);
  const [politeAnnouncement, setPoliteAnnouncement] = useState("");
  const [assertiveAnnouncement, setAssertiveAnnouncement] = useState("");
  const timerIdRef = useRef(null);
  const autoSubmittedRef = useRef(false);
  const lowTimeAnnouncedRef = useRef(false);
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

  useEffect(() => {
    let cancelled = false;
    api.pteCoreMock.plan()
      .then(d => { if (!cancelled) { setPlan(d); setPlanError(""); } })
      .catch(e => { if (!cancelled) setPlanError(e.message || "The mock test could not be loaded."); });
    return () => { cancelled = true; };
  }, [planVersion]);

  // Resume an attempt in progress (same questions, answers so far, same server clock); score one
  // whose time ran out while away; or re-open the report this tab just finished.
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
        if (d?.expiredSessionId && !viewOnly) {
          let scored;
          try {
            scored = await api.pteCoreMock.complete(d.expiredSessionId);
          } catch (e) {
            // Already scored — e.g. by React's development double-run of this effect, or another tab.
            if (e.code !== "SESSION_ALREADY_COMPLETED") throw e;
            scored = await api.pteCoreMock.result(d.expiredSessionId);
          }
          if (!cancelled) showResult(scored);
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
      autoSubmittedRef.current = false; lowTimeAnnouncedRef.current = false;
      setResult(null); setResultRows([]); setTimedOut(false);
      setSession(d); setIdx(0); setAnswered({}); setTimeUp(false); setTerminal(null); setRemainingMs(null);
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
    setResult(null); setResultRows([]); setTimedOut(false); setSession(null); setTerminal(null); setTimeUp(false);
    setIdx(0); setAnswered({}); setSaved({}); setDraftsLoaded(false);
    // Back on the list: refresh it so the attempt just finished is counted.
    setPlanVersion(v => v + 1);
  }

  // Drafts and position survive a refresh, keyed per attempt (same approach as the original mock).
  const sessionId = session?.testSession?._id;
  const draftKey = sessionId ? `pte_core_mock_drafts_${sessionId}` : null;
  const idxKey = sessionId ? `pte_core_mock_idx_${sessionId}` : null;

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

  async function finish() {
    if (!session) return;
    setFinishing(true); setPoliteAnnouncement("Finishing your test…");
    try {
      const d = await api.pteCoreMock.complete(session.testSession._id);
      showResult(d);
      if (draftKey) safeLocal.removeItem(draftKey);
      if (idxKey) safeLocal.removeItem(idxKey);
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
        setTimeUp(false);
      }
    } finally {
      setFinishing(false);
    }
  }

  // One countdown per attempt, always computed from the server's expiresAt — never a local
  // counter — so a refresh, a background tab or a second tab all show the same time.
  useEffect(() => {
    if (!session || result || terminal) return;
    const expiresAtMs = new Date(session.testSession.expiresAt).getTime();
    function tick() {
      const remaining = expiresAtMs - Date.now();
      setRemainingMs(Math.max(0, remaining));
      if (remaining > 0 && remaining <= 2 * 60 * 1000 && !lowTimeAnnouncedRef.current) {
        lowTimeAnnouncedRef.current = true;
        setPoliteAnnouncement("Less than 2 minutes remaining.");
      }
      if (remaining <= 0) {
        clearInterval(timerIdRef.current);
        if (!autoSubmittedRef.current && !viewOnly) {
          autoSubmittedRef.current = true;
          setAssertiveAnnouncement("Time is up. Submitting your test now.");
          setTimeUp(true);
          finish();
        }
      }
    }
    tick();
    timerIdRef.current = setInterval(tick, 1000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timerIdRef.current);
      document.removeEventListener("visibilitychange", tick);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, result, terminal]);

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
    return <CoreMockResult testSession={result} rows={resultRows} timedOut={timedOut} onStartNew={startOver} liveRegions={liveRegions}/>;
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
      <div className="mock-card panel">
        <div className="mock-icon-badge"><Trophy size={30}/></div>
        <h2>Full PTE Core Mock Tests</h2>
        <p>{mocks.length || 5} mock tests, each covering Speaking, Listening, Writing and Reading in one timed sitting
          {plan ? ` (${plan.questionsPerMock ?? plan.maxQuestions} questions each)` : ""}, scored from your actual answers.
          Each mock always has the same questions, so a re-attempt shows your progress on the same paper, and
          each mock uses its own questions wherever the question bank has enough.</p>
        <div className="mock-section-chips">
          {SECTION_ORDER.map(s => {
            const Icon = SECTION_ICONS[s];
            const lock = lockReason(currentUser, s);
            return <span className={lock ? "mock-section-chip is-locked" : "mock-section-chip"} key={s} title={lock?.label}>
              {lock ? <Lock size={14} aria-hidden="true"/> : Icon && <Icon size={14}/>} {SECTION_LABELS[s]}
            </span>;
          })}
        </div>
        {plan && <p className="muted">Time limit: about {plan.minDurationMinutes === plan.maxDurationMinutes
          ? plan.maxDurationMinutes : `${plan.minDurationMinutes}–${plan.maxDurationMinutes}`} minutes, set from the
          number of questions in the mock. The clock keeps running if you leave the page.</p>}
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
        <NavLink className="link mock-card__history" to="/history">See your previous attempts</NavLink>
      </div>
      {plan && <section className="panel" style={{ maxWidth: 760, margin: "0 auto 24px" }}>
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
      </section>}
      {plan && <section className="panel" style={{ maxWidth: 760, margin: "0 auto 40px" }}>
        <SectionHeader label="Paper" title="What each mock contains"
          description="Tasks run in this order. Every mock has the same number of questions per task — the upper limit of each range — and its questions never change between attempts."/>
        <PerformanceTable
          columns={[
            { key: "section", label: "Skill", render: r => SECTION_LABELS[r.section] || titleCase(r.section) },
            { key: "task", label: "Task", render: r => <b>{r.label}</b> },
            { key: "range", label: "Questions", align: "right", render: r => <span className="num-mono">{r.perMock ?? r.max}</span> },
            // Informational only — the server decides whether a test can start.
            { key: "available", label: "Active in bank", align: "right", render: r => r.available < r.min
                ? <span className="exam-mark is-none num-mono" title={`${r.min - r.available} more active needed`}>{r.available}</span>
                : <span className="num-mono">{r.available}</span> }
          ]}
          rows={plan.plan.map(t => ({ ...t, id: `${t.section}-${t.type}` }))}
        />
      </section>}
    </Page></>;
  }

  if (timeUp) {
    return <>{liveRegions}<Page title="PTE Core Mock Test" subtitle="A full four-skill PTE Core examination.">
      <div className="mock-card panel mock-terminal">
        <div className="mock-icon-badge tone-warning"><Clock3 size={30}/></div>
        <h2>Time's Up</h2>
        <p>Submitting your test now…</p>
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
  const savedOnlyCount = Object.keys(saved).filter(key => !answered[key]).length;

  const confirmTitle = savedOnlyCount > 0
    ? "You have saved answers that are not submitted"
    : unansweredCount > 0 ? "Submit with questions unanswered?" : "Submit your test?";
  const confirmMessage = savedOnlyCount > 0
    ? `${savedOnlyCount} ${savedOnlyCount === 1 ? "question is" : "questions are"} saved but not submitted, `
      + "and saved answers score nothing — only submitted ones are marked. "
      + `You have attempted ${answeredCount} of ${total} questions. Go back and submit them, or finish anyway?`
    : unansweredCount > 0
    ? `You have attempted ${answeredCount} of ${total} questions. `
      + `${unansweredCount} ${unansweredCount === 1 ? "question" : "questions"} will be left unanswered and score nothing. `
      + "Are you sure you want to submit?"
    : `You have attempted all ${total} questions. Are you sure you want to submit? You cannot return to this attempt afterwards.`;

  const sharedProps = { question: q, testSessionId: session.testSession._id, onAnswered, existingResult: answered[safeIdx] };

  return <>{liveRegions}<Page title={session.testSession.mockNumber ? `Mock Test ${session.testSession.mockNumber}` : "PTE Core Mock Test"} subtitle="Speaking → Listening → Writing → Reading, one overall result.">
    <ShortfallNote shortfalls={session.testSession.shortfalls} override/>
    <div className="mock-progress-bar">
      <span>Question {safeIdx + 1} of {total}</span>
      <span className="chip">{SECTION_LABELS[q.section] || q.section}</span>
      <span className="chip">{thisTask?.label || taskLabel(q.type)}{thisTask ? ` · ${taskPositions[safeIdx]} of ${thisTask.issued}` : ""}</span>
      <div className="mock-progress-bar__end">
        <MockTimer remainingMs={remainingMs}/>
        <Button variant={isLast ? "primary" : "tertiary"} size="sm" icon={<Flag/>}
          loading={finishing} loadingLabel="Finishing..." onClick={() => setShowConfirm(true)} disabled={viewOnly}>Finish Test</Button>
      </div>
    </div>
    <div className="mock-progress-track" role="progressbar" aria-valuenow={safeIdx + 1} aria-valuemin={1} aria-valuemax={total} aria-valuetext={`Question ${safeIdx + 1} of ${total}`}>
      <div className="mock-progress-fill" style={{ width: `${((safeIdx + 1) / total) * 100}%` }}/>
    </div>
    <div className="mock-layout">
      <div className="mock-layout__main">
        <TaskRail taskPanels={false}>
          {/* The same component practice renders for each task, keyed per question so no answer or
              result carries over from one question to the next. `type` is the question's real type,
              so each answer is filed under its task. */}
          {draftsLoaded && <>
            {q.section === "speaking" && <SpeakingTaskModule {...sharedProps} key={q._id} type={q.type}/>}
            {q.section === "writing" && <WritingTaskModule {...sharedProps} key={q._id} type={q.type} savedDraft={saved[safeIdx]} onSaveDraft={onSaveDraft}/>}
            {q.section === "reading" && <ReadingTask {...sharedProps} key={q._id} savedDraft={saved[safeIdx]} onSaveDraft={onSaveDraft}/>}
            {q.section === "listening" && <ListeningTask {...sharedProps} key={q._id} savedDraft={saved[safeIdx]} onSaveDraft={onSaveDraft}/>}
          </>}
        </TaskRail>
        <div className="mock-nav btn-group" role="group" aria-label="Test navigation">
          <NavButton direction="previous" disabled={safeIdx === 0} onClick={() => setIdx(safeIdx - 1)}>Previous</NavButton>
          {!isLast && <NavButton direction="next" onClick={() => setIdx(safeIdx + 1)}>Next</NavButton>}
        </div>
      </div>
      <MockQuestionNav questions={session.questions} idx={safeIdx} answered={answered} saved={saved} onJump={setIdx}/>
    </div>
    <ConfirmDialog open={showConfirm} title={confirmTitle} message={confirmMessage} confirmLabel="Finish Test" busy={finishing}
      onConfirm={() => { setShowConfirm(false); finish(); }} onCancel={() => setShowConfirm(false)}/>
  </Page></>;
}
