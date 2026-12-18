import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { ArrowLeft, Check, CheckCircle2, Minus, X } from "lucide-react";
import { api } from "../api.js";
import { Badge, Page } from "../components/common.jsx";
import { ButtonLink, NavButton } from "../components/Button.jsx";
import { AnalyticsSkeleton, ErrorState, Metric, MetricStrip, taskLabel, titleCase } from "../components/analytics.jsx";
import { SECTION_LABELS } from "../practiceTaskRegistry.js";
import { answerOutcome } from "../analytics/mockScoring.js";
import { applyStructuredContent } from "../practice/listeningData/shared.js";
import { OwnRecording } from "../practice/MyRecordings.jsx";
import { mediaUrl } from "../mediaUrl.js";

// PTE Core Mock Test — Answer Review (/mock/review/:attemptId).
//
// Opened from a COMPLETED attempt's result page (or My Results). Everything comes from one request,
// GET /api/pte-core-mock/:id/review, which the server refuses while the attempt is in progress — so
// no answer key ever reaches the browser before the test is finished. The attempt id is in the URL
// and the open question in ?q=, so a refresh lands on the same question of the same attempt.
//
// Nothing here scores anything. Each answer's status comes from its stored evaluation through the
// same rule the result page uses (analytics/mockScoring.js answerOutcome), so the two never disagree:
//   objective  — compared against the question bank's own key, laid out per task type (choices,
//                blanks, word order, highlighted words, dictation) with the comparisons the
//                server's scorer makes (server/src/scoring/objective.js);
//   subjective — the student's own response next to any reference the question stores, plus the
//                stored AI evaluation. A reference is one acceptable response, never the only one,
//                and nothing is marked wrong for differing from it.

const SECTION_ORDER = ["speaking", "writing", "reading", "listening"];

const STATUS = {
  correct: { label: "Correct", tone: "good", icon: Check },
  partial: { label: "Partially correct", tone: "warn", icon: Minus },
  incorrect: { label: "Incorrect", tone: "bad", icon: X },
  unanswered: { label: "Not answered", tone: "neutral", icon: Minus },
  pending: { label: "Being evaluated", tone: "info", icon: Minus },
  failed: { label: "Evaluation failed", tone: "neutral", icon: Minus },
  unscored: { label: "Not scored", tone: "neutral", icon: Minus }
};

/** The status of one reviewed question, from its stored evaluation (same rule as the result page). */
export function reviewStatus(item) {
  if (!item?.submission) return "unanswered";
  const outcome = answerOutcome(item.submission);
  if (outcome.state === "pending") return "pending";
  if (outcome.state === "failed") return "failed";
  if (outcome.state !== "scored") return "unscored";
  return outcome.label === "correct" ? "correct" : outcome.label === "partial" ? "partial" : "incorrect";
}

// The server's scorers compare typed words this way (scoring/objective.js normalizeText); the review
// marks blanks and dictation words with the same comparison, so it agrees with the score.
const normalizeText = text => String(text ?? "").toLowerCase().trim().replace(/[.,!?;:"'`]/g, "").replace(/\s+/g, " ");
const filled = value => value !== null && value !== undefined && value !== "";
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

function StatusBadge({ status }) {
  const s = STATUS[status] || STATUS.unscored;
  const Icon = s.icon;
  return <Badge tone={s.tone}><Icon size={13} aria-hidden="true"/>{s.label}</Badge>;
}

function Block({ title, tone, children }) {
  return <div className={`review-block${tone ? ` is-${tone}` : ""}`}>
    <b className="review-block__title">{title}</b>
    {children}
  </div>;
}

const NotAnswered = () => <p className="muted review-empty">You did not submit an answer to this question.</p>;

// --- Objective tasks --------------------------------------------------------------------------

/** Multiple choice (single or multiple answers), Select Missing Word: every option, marked. */
function ChoiceReview({ question, submission, correctIndexes }) {
  const correct = new Set((correctIndexes || []).map(Number));
  const raw = submission?.answer;
  const picked = new Set((Array.isArray(raw) ? raw : filled(raw) ? [raw] : []).map(Number));
  return <ul className="review-options">
    {(question.options || []).map((option, i) => {
      const isPicked = picked.has(i);
      const isCorrect = correct.has(i);
      const cls = isPicked && isCorrect ? "is-correct" : isPicked ? "is-incorrect" : isCorrect ? "is-missed" : "";
      return <li key={i} className={`review-option ${cls}`}>
        <span className="review-option__letter">{LETTERS[i] || i + 1}</span>
        <span className="review-option__text">{option}</span>
        <span className="review-option__tags">
          {isPicked && <span className={`review-tag ${isCorrect ? "is-correct" : "is-incorrect"}`}>{isCorrect ? <Check size={12}/> : <X size={12}/>}Your answer</span>}
          {isCorrect && <span className="review-tag is-key"><CheckCircle2 size={12}/>Correct answer</span>}
        </span>
      </li>;
    })}
  </ul>;
}

/** Reorder Paragraphs: the student's order and the correct one. The scorer awards one mark per
 *  correctly ordered ADJACENT pair, so each paragraph is marked by whether it correctly follows the
 *  one above it. */
function ReorderReview({ question, submission }) {
  const options = question.options || [];
  const correctOrder = Array.isArray(question.answer) ? question.answer.map(Number) : [];
  const studentOrder = Array.isArray(submission?.answer) ? submission.answer.map(Number) : null;
  const item = i => <><span className="review-option__letter">{LETTERS[i] || i + 1}</span><span className="review-option__text">{options[i]}</span></>;
  return <div className="review-columns">
    <Block title="Your order">
      {studentOrder ? <ol className="review-options is-ordered">
        {studentOrder.map((optionIndex, pos) => {
          const follows = pos > 0 && correctOrder.indexOf(optionIndex) === correctOrder.indexOf(studentOrder[pos - 1]) + 1;
          const cls = pos === 0 ? "" : follows ? "is-correct" : "is-incorrect";
          return <li key={pos} className={`review-option ${cls}`}>{item(optionIndex)}
            {pos > 0 && <span className="review-option__tags"><span className={`review-tag ${follows ? "is-correct" : "is-incorrect"}`}>
              {follows ? <><Check size={12}/>Follows correctly</> : <><X size={12}/>Out of sequence</>}
            </span></span>}
          </li>;
        })}
      </ol> : <NotAnswered/>}
    </Block>
    <Block title="Correct order" tone="key">
      <ol className="review-options is-ordered">
        {correctOrder.map((optionIndex, pos) => <li key={pos} className="review-option is-missed">{item(optionIndex)}</li>)}
      </ol>
    </Block>
  </div>;
}

/** One blank, marked in place: the student's word, and the correct word beside it when it differs. */
function ReviewBlank({ student, correct, isRight }) {
  if (isRight) return <span className="review-blank is-correct" title="Correct"><Check size={12} aria-hidden="true"/>{student}</span>;
  return <span className="review-blank-pair">
    <span className={`review-blank ${filled(student) ? "is-incorrect" : "is-empty"}`} title="Your answer">
      {filled(student) ? <><X size={12} aria-hidden="true"/>{student}</> : "(blank)"}
    </span>
    <span className="review-blank is-key" title="Correct answer"><CheckCircle2 size={12} aria-hidden="true"/>{correct ?? "—"}</span>
  </span>;
}

/** Fill in the Blanks with a passage of "____" markers: Reading (drag and drop, an option index per
 *  blank) and Listening (typed words, compared like the scorer: case and punctuation ignored). */
function PassageBlanksReview({ passage, blanks }) {
  const parts = String(passage || "").split("____");
  return <div className="passage review-passage">
    {parts.map((text, i) => <React.Fragment key={i}>
      {text}
      {i < parts.length - 1 && blanks[i] && <ReviewBlank {...blanks[i]}/>}
    </React.Fragment>)}
  </div>;
}

function DragDropReview({ question, submission }) {
  const options = question.options || [];
  const key = Array.isArray(question.answer) ? question.answer.map(Number) : [];
  const given = Array.isArray(submission?.answer) ? submission.answer : [];
  const blanks = key.map((correctIndex, i) => ({
    student: filled(given[i]) ? options[Number(given[i])] : null,
    correct: options[correctIndex],
    isRight: filled(given[i]) && Number(given[i]) === correctIndex
  }));
  return <PassageBlanksReview passage={question.passage} blanks={blanks}/>;
}

function TypedBlanksReview({ question, submission }) {
  // The passage and blanks as the Listening task itself builds them from the stored content.
  const shaped = question.content ? applyStructuredContent({ ...question }, "fill-blanks-typed", question.content) : question;
  const key = Array.isArray(question.answer) ? question.answer : (shaped.localBlankAnswers || []);
  const given = Array.isArray(submission?.answer) ? submission.answer : [];
  const blanks = key.map((correct, i) => ({
    student: filled(given[i]) ? String(given[i]) : null,
    correct,
    isRight: Boolean(normalizeText(given[i])) && normalizeText(given[i]) === normalizeText(correct)
  }));
  return <PassageBlanksReview passage={shaped.passage} blanks={blanks}/>;
}

/** Reading & Writing: Fill in the Blanks — each blank has its own options; the key is an option
 *  index per blank, in passage order. */
function DropdownBlanksReview({ question, submission }) {
  const key = Array.isArray(question.answer) ? question.answer.map(Number) : [];
  const given = Array.isArray(submission?.answer) ? submission.answer : [];
  let blankIndex = -1;
  return <div className="passage review-passage">
    {(question.content || []).map((part, i) => {
      if (part?.type !== "blank") return <span key={i}>{part?.value ?? part?.text ?? ""}</span>;
      blankIndex += 1;
      const b = blankIndex;
      const options = part.options || [];
      const student = filled(given[b]) ? options[Number(given[b])] : null;
      return <ReviewBlank key={i} student={student} correct={options[key[b]]} isRight={filled(given[b]) && Number(given[b]) === key[b]}/>;
    })}
  </div>;
}

/** Highlight Incorrect Words: the passage, with the student's picks and the words that were wrong
 *  (and what the recording actually said) marked in place. */
function HighlightReview({ question, submission, answerKey }) {
  const shaped = question.content ? applyStructuredContent({ ...question }, "highlight-incorrect-words", question.content) : null;
  const segments = shaped?.passageSegments
    || (question.options || []).flatMap((word, index) => [{ type: "word", index, text: word }, { type: "text", value: " " }]);
  const correct = new Set((answerKey?.correctIndexes || []).map(Number));
  const corrections = answerKey?.corrections || {};
  const picked = new Set((Array.isArray(submission?.answer) ? submission.answer : []).map(Number));
  return <div className="passage review-passage">
    {segments.map((seg, i) => {
      if (seg.type !== "word") return <span key={i}>{seg.value}</span>;
      const isPicked = picked.has(seg.index);
      const isWrongWord = correct.has(seg.index);
      if (!isPicked && !isWrongWord) return <span key={i}>{seg.text}</span>;
      const cls = isPicked && isWrongWord ? "is-correct" : isPicked ? "is-incorrect" : "is-missed";
      const title = isPicked && isWrongWord ? "You found this incorrect word" : isPicked ? "This word was correct — selecting it cost a mark" : "An incorrect word you did not select";
      return <span key={i} className={`review-word ${cls}`} title={title}>
        {seg.text}{isWrongWord && corrections[seg.index] ? <em className="review-word__fix"> → {corrections[seg.index]}</em> : null}
      </span>;
    })}
  </div>;
}

/** Write From Dictation: the sentence, each word marked as the scorer compares it (position by
 *  position, case and punctuation ignored), and the student's own text. */
function DictationReview({ question, submission }) {
  const reference = typeof question.answer === "string" ? question.answer : "";
  const written = typeof submission?.answer === "string" ? submission.answer : "";
  const said = normalizeText(written).split(" ").filter(Boolean);
  const words = reference.split(/\s+/).filter(Boolean);
  return <div className="review-columns">
    <Block title="Your answer">{written.trim() ? <p className="review-text">{written}</p> : <NotAnswered/>}</Block>
    <Block title="Correct sentence" tone="key">
      <p className="review-text">
        {words.map((word, i) => {
          const hit = said[i] && said[i] === normalizeText(word);
          return <React.Fragment key={i}><span className={`review-word ${submission ? (hit ? "is-correct" : "is-missed") : ""}`}>{word}</span>{" "}</React.Fragment>;
        })}
      </p>
    </Block>
  </div>;
}

function ObjectiveReview({ item }) {
  const { question, submission, answerKey } = item;
  const type = question.type;
  let body;
  if (type === "reorder") body = <ReorderReview question={question} submission={submission}/>;
  else if (type === "fill-blanks-dragdrop") body = <DragDropReview question={question} submission={submission}/>;
  else if (type === "fill-blanks-typed") body = <TypedBlanksReview question={question} submission={submission}/>;
  else if (type === "fib-dropdown") body = <DropdownBlanksReview question={question} submission={submission}/>;
  else if (type === "highlight-incorrect-words") body = <HighlightReview question={question} submission={submission} answerKey={answerKey}/>;
  else if (type === "write-dictation") body = <DictationReview question={question} submission={submission}/>;
  else if (Array.isArray(question.options) && question.options.length) {
    const correctIndexes = answerKey?.correctIndexes
      || (Array.isArray(question.answer) ? question.answer : filled(question.answer) ? [question.answer] : []);
    body = <ChoiceReview question={question} submission={submission} correctIndexes={correctIndexes}/>;
  } else {
    body = <Block title="Your answer">{submission ? <p className="review-text">{describeAnswer(submission.answer)}</p> : <NotAnswered/>}</Block>;
  }
  const showsKeyInline = ["reorder", "write-dictation"].includes(type);
  return <>
    {!submission && type !== "reorder" && type !== "write-dictation" && <NotAnswered/>}
    {body}
    {!showsKeyInline && <Block title="Correct answer" tone="key">
      <p className="review-text">{answerKey?.correctAnswerText || "The answer key for this question is not available."}</p>
    </Block>}
  </>;
}

function describeAnswer(answer) {
  if (Array.isArray(answer)) return answer.join(", ");
  if (answer === null || answer === undefined || answer === "") return "—";
  return String(answer);
}

// --- Subjective tasks -------------------------------------------------------------------------

const SAMPLE_LABEL = {
  "answer-short-question": "Expected answer",
  "describe-image": "Sample answer"
};

function SubjectiveReview({ item }) {
  const { question, submission, reference } = item;
  const isSpeaking = question.section === "speaking";
  const responseText = (typeof submission?.answer === "string" && submission.answer.trim()) ? submission.answer : submission?.transcript;
  const words = responseText ? responseText.trim().split(/\s+/).filter(Boolean).length : 0;
  return <>
    <Block title="Your response">
      {!submission ? <NotAnswered/> : <>
        {isSpeaking && submission.hasAudio && submission._id && <div className="review-audio">
          <OwnRecording submissionId={submission._id} label="your recording"/>
        </div>}
        {responseText
          ? <>{isSpeaking && <span className="review-block__sub">What we heard</span>}<p className="review-text">{responseText}</p>
              {!isSpeaking && <span className="review-block__sub">{words} {words === 1 ? "word" : "words"}</span>}</>
          : <p className="muted">{isSpeaking ? "No transcript is available for this recording." : "No text was submitted."}</p>}
      </>}
    </Block>
    {reference?.text && <Block title={question.type === "read-aloud" ? "Text to read aloud" : "Sentence in the recording"} tone="key">
      <p className="review-text">{reference.text}</p>
    </Block>}
    {reference?.sample && <Block title={SAMPLE_LABEL[question.type] || "Sample answer"} tone="key">
      <p className="review-text review-text--pre">{reference.sample}</p>
      <span className="review-block__sub">One possible response — other answers can score just as well.</span>
    </Block>}
    {reference?.recording && <Block title="What the recording said">
      <p className="review-text">{reference.recording}</p>
    </Block>}
    {!reference && <p className="muted review-note">This question has no stored sample answer to compare with.</p>}
    {submission && <EvaluationFeedback submission={submission}/>}
  </>;
}

/** The stored evaluation of a subjective answer: the same fields the practice result shows. */
function EvaluationFeedback({ submission }) {
  const status = submission.evaluationStatus;
  if (status === "PENDING" || status === "PROCESSING") {
    return <Block title="Evaluation"><p className="muted">This answer is still being evaluated. Its feedback will appear here once evaluation is complete.</p></Block>;
  }
  const f = submission.feedback || {};
  if (status === "FAILED") {
    return <Block title="Evaluation"><p className="muted">{f.overall || "This answer could not be evaluated, so it has no score or feedback yet."}</p></Block>;
  }
  const criteria = f.criteria ? Object.entries(f.criteria) : [];
  const scored = Number.isFinite(Number(submission.score)) && Number(submission.maxScore) > 0;
  return <Block title={f.scoringMethod === "ai" ? "AI evaluation" : "Evaluation"}>
    {scored && <p className="review-score num-mono">{submission.score} / {submission.maxScore}</p>}
    <p className="review-block__sub">The status above comes from this evaluation score, not from matching a sample answer.</p>
    {!!criteria.length && <div className="feedback-group"><b>Breakdown</b>
      {criteria.map(([name, value]) => <p key={name} style={{ textTransform: "capitalize" }}>{name}: {value} / 100</p>)}</div>}
    {!!f.strengths?.length && <div className="feedback-group"><b>Strengths</b>{f.strengths.map((x, i) => <p key={i}>{x}</p>)}</div>}
    {!!f.improvements?.length && <div className="feedback-group"><b>What to improve</b>{f.improvements.map((x, i) => <p key={i}>{x}</p>)}</div>}
    {!!f.mistakes?.length && <div className="feedback-group"><b>Mistakes</b>{f.mistakes.map((m, i) => <div key={i} style={{ marginBottom: 10 }}>
      <p style={{ textTransform: "capitalize" }}><b>{m.type}</b>{m.studentText ? ` — "${m.studentText}"` : ""}</p>
      {m.problem && <p className="muted">{m.problem}</p>}
      {m.correction && <p>Suggested correction: "{m.correction}"</p>}
    </div>)}</div>}
    {f.correctedResponse && <div className="feedback-group"><b>A corrected version of your response</b><p>{f.correctedResponse}</p></div>}
    {f.overall && <p className="feedback-overall">{f.overall}</p>}
    {f.note && <p className="muted feedback-note">{f.note}</p>}
    {f.scoringMethod === "heuristic" && <p className="muted">This is an automatic estimate made while AI evaluation was unavailable, so it is not counted in your scores.</p>}
  </Block>;
}

// --- One question -----------------------------------------------------------------------------

function QuestionMaterial({ question }) {
  const blanksInPassage = ["fill-blanks-dragdrop", "fill-blanks-typed", "fib-dropdown", "highlight-incorrect-words"].includes(question.type);
  return <>
    {question.prompt && <p className="instruction">{question.prompt}</p>}
    {question.imageUrl && <img className="review-image" src={mediaUrl(question.imageUrl)} alt={question.title || "Question image"}/>}
    {question.audioUrl && <audio className="audio" controls preload="none" src={mediaUrl(question.audioUrl)}/>}
    {question.passage && !blanksInPassage && question.type !== "read-aloud" && <div className="passage">{question.passage}</div>}
  </>;
}

function ReviewQuestion({ item, total, taskName }) {
  const status = reviewStatus(item);
  if (item.missing || !item.question) {
    return <section className="panel review-card">
      <div className="review-card__head"><span className="chip">Question {item.number} of {total}</span><StatusBadge status={status}/></div>
      <p className="muted">This question is no longer in the question bank, so it cannot be shown.</p>
    </section>;
  }
  const { question, submission } = item;
  const objective = question.evaluationType === "objective";
  const explanation = question.explanation;
  const scorerNotes = objective && Array.isArray(submission?.feedback?.feedback)
    ? submission.feedback.feedback.filter(line => line && line !== explanation)
    : [];
  return <section className={`panel review-card is-${status}`} aria-labelledby={`review-q-${item.number}`}>
    <div className="review-card__head">
      <span className="chip">Question {item.number} of {total}</span>
      <span className="chip">{SECTION_LABELS[question.section] || titleCase(question.section)}</span>
      <span className="chip">{taskName}</span>
      <span className="review-card__status"><StatusBadge status={status}/></span>
    </div>
    <h2 id={`review-q-${item.number}`} className="review-card__title">{question.title}</h2>
    <QuestionMaterial question={question}/>
    {objective ? <ObjectiveReview item={item}/> : <SubjectiveReview item={item}/>}
    {(scorerNotes.length > 0 || explanation) && <Block title="Explanation">
      {scorerNotes.map((line, i) => <p key={i} className="review-text">{line}</p>)}
      {explanation && <p className="review-text">{explanation}</p>}
    </Block>}
  </section>;
}

function ReviewNav({ items, current, onJump }) {
  const groups = [];
  items.forEach((item, i) => {
    const section = item.question?.section || "other";
    const last = groups[groups.length - 1];
    if (last && last.section === section) last.items.push({ item, i });
    else groups.push({ section, items: [{ item, i }] });
  });
  return <aside className="panel mock-qnav review-qnav" aria-label="Questions">
    <div className="mock-qnav__key review-qnav__key">
      <span><i className="mock-qnav-swatch review-swatch is-correct" aria-hidden="true"/>Correct</span>
      <span><i className="mock-qnav-swatch review-swatch is-partial" aria-hidden="true"/>Partial</span>
      <span><i className="mock-qnav-swatch review-swatch is-incorrect" aria-hidden="true"/>Incorrect</span>
      <span><i className="mock-qnav-swatch review-swatch is-unanswered" aria-hidden="true"/>Not answered</span>
    </div>
    {groups.map(group => <div className="mock-qnav__group" key={`${group.section}-${group.items[0].i}`}>
      <span className="mock-qnav__label">{SECTION_LABELS[group.section] || titleCase(group.section)}
        <b className="num-mono">{group.items.filter(({ item }) => reviewStatus(item) === "correct").length}/{group.items.length}</b></span>
      <div className="mock-qnav__row">
        {group.items.map(({ item, i }) => {
          const status = reviewStatus(item);
          return <button key={item.questionId || i} type="button"
            className={`mock-qnav-item review-qnav-item is-${status}${i === current ? " current" : ""}`}
            onClick={() => onJump(i)} aria-current={i === current || undefined}
            title={`Question ${item.number} — ${(STATUS[status] || STATUS.unscored).label}`}>{item.number}</button>;
        })}
      </div>
    </div>)}
  </aside>;
}

// --- Page ---------------------------------------------------------------------------------------

export default function MockReview() {
  const { attemptId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loadKey, setLoadKey] = useState(0);

  useEffect(() => {
    let live = true;
    setData(null);
    setError(null);
    api.pteCoreMock.review(attemptId)
      .then(d => { if (live) setData(d); })
      .catch(e => { if (live) setError(e); });
    return () => { live = false; };
  }, [attemptId, loadKey]);

  const items = data?.items || [];
  const testSession = data?.testSession;
  const requested = Number(searchParams.get("q"));
  const current = Math.min(Math.max(0, items.findIndex(item => item.number === requested)), Math.max(0, items.length - 1));
  const goTo = useCallback(index => {
    const item = items[index];
    if (!item) return;
    setSearchParams(params => { const next = new URLSearchParams(params); next.set("q", String(item.number)); return next; }, { replace: true });
    window.scrollTo?.({ top: 0, behavior: "smooth" });
  }, [items, setSearchParams]);

  const counts = useMemo(() => {
    const c = { correct: 0, partial: 0, incorrect: 0, unanswered: 0, pending: 0, other: 0 };
    for (const item of items) {
      const s = reviewStatus(item);
      if (s in c) c[s] += 1; else c.other += 1;
    }
    return c;
  }, [items]);

  const title = testSession?.mockNumber ? `Answer Review — Mock Test ${testSession.mockNumber}` : "Answer Review";
  const back = <ButtonLink variant="secondary" to="/mock" icon={<ArrowLeft/>}>Back to mock tests</ButtonLink>;

  if (error) {
    const notDone = error.code === "SESSION_NOT_COMPLETED";
    return <Page title="Answer Review" actions={back}>
      <ErrorState
        title={notDone ? "This test has not been completed yet" : error.code === "NOT_FOUND" ? "This test attempt was not found" : "The review could not be loaded"}
        body={notDone ? "Answers can be reviewed once the whole test has been submitted." : error.message}
        onRetry={notDone || error.code === "NOT_FOUND" ? undefined : () => setLoadKey(k => k + 1)}/>
    </Page>;
  }
  if (!data) {
    return <Page title="Answer Review" actions={back}><AnalyticsSkeleton rows={4}/></Page>;
  }
  if (!items.length) {
    return <Page title={title} actions={back}><div className="panel"><p className="muted">This attempt has no questions to review.</p></div></Page>;
  }

  const item = items[current];
  const section = item.question?.section;
  const taskName = item.question
    ? (testSession?.taskPlan || []).find(t => t.section === item.question.section && t.type === item.question.type)?.label || taskLabel(item.question.type)
    : "";
  const sections = SECTION_ORDER.filter(s => items.some(i => i.question?.section === s));
  const submitted = testSession?.submittedAt ? new Date(testSession.submittedAt).toLocaleString() : null;

  return <Page title={title}
    subtitle={`Every question from this attempt, with your answer and the correct or reference answer.${submitted ? ` Submitted ${submitted}.` : ""}`}
    actions={back}>
    <div className="page-stack">
      <MetricStrip>
        <Metric label="Correct" value={counts.correct} hint="full marks"/>
        <Metric label="Partially correct" value={counts.partial} hint="some marks"/>
        <Metric label="Incorrect" value={counts.incorrect} hint="no marks"/>
        <Metric label="Not answered" value={counts.unanswered} hint={`of ${items.length} questions`}/>
        {counts.pending > 0 && <Metric label="Being evaluated" value={counts.pending} hint="feedback to follow"/>}
      </MetricStrip>

      <div className="question-list-filters review-tabs" role="tablist" aria-label="Review by skill">
        {sections.map(s => {
          const inSection = items.filter(i => i.question?.section === s);
          return <button key={s} type="button" role="tab" aria-selected={section === s}
            className={section === s ? "question-list-filter active" : "question-list-filter"}
            onClick={() => goTo(items.findIndex(i => i.question?.section === s))}>
            {SECTION_LABELS[s] || titleCase(s)} <span className="num-mono review-tabs__count">{inSection.length}</span>
          </button>;
        })}
      </div>

      <div className="mock-layout">
        <div className="mock-layout__main">
          <ReviewQuestion key={item.questionId || current} item={item} total={items.length} taskName={taskName}/>
          <div className="mock-nav btn-group" role="group" aria-label="Review navigation">
            <NavButton direction="previous" disabled={current === 0} onClick={() => goTo(current - 1)}>Previous</NavButton>
            <NavButton direction="next" disabled={current >= items.length - 1} onClick={() => goTo(current + 1)}>Next</NavButton>
          </div>
        </div>
        <ReviewNav items={items} current={current} onJump={goTo}/>
      </div>
    </div>
  </Page>;
}
