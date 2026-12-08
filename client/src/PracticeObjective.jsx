import React, { useEffect, useRef, useState, Fragment } from "react";
import { CheckCircle2, Eye, EyeOff, FileText, RefreshCw, RotateCcw, Save, X } from "lucide-react";
import { api } from "./api.js";
import { useToast } from "./components/toast.jsx";
import { Button, IconButton } from "./components/Button.jsx";
import TaskTips, { AI_SCORING_NOTE, OBJECTIVE_SCORING_NOTE } from "./practice/TaskTips.jsx";
import { ANSWER_MAX_LENGTH, BLANK_MAX_LENGTH, BLANK_CHAR_LIMITS, TASK_CHAR_LIMITS, countCharacters, countWords } from "./practice/answerLimits.js";
import { audioUrl } from "./practice/listeningData/shared.js";
import { mediaUrl } from "./mediaUrl.js";
import { localTranscriptFor, TRANSCRIPT_IS_ANSWER } from "./practice/listeningData/localTranscripts.js";
import BlankSelect from "./practice/BlankSelect.jsx";
import { useMockNext } from "./practice/mockTimers.js";
import summarizeSpokenTextContent from "../content/listening/summarize-spoken-text/summarize_spoken_text.json";

const LOCAL_SUMMARIZE_SPOKEN_TEXT = Array.isArray(summarizeSpokenTextContent) ? summarizeSpokenTextContent : [];
const MONGO_OBJECT_ID = /^[a-fA-F0-9]{24}$/;

function isPersistedQuestionId(id) {
  return typeof id === "string" && MONGO_OBJECT_ID.test(id);
}

function normalizeDictation(text) {
  return (text || "").toLowerCase().trim().replace(/[.,!?;:"'`]/g, "").replace(/\s+/g, " ");
}

function localObjectiveResult(score, maxScore, correct, messages, correctAnswerText) {
  return {
    evaluationType: "objective",
    evaluationStatus: "COMPLETED",
    score,
    maxScore,
    feedback: {
      correct,
      feedback: messages,
      correctAnswerText: correctAnswerText ?? null
    }
  };
}

// Bundled listening JSON uses short content ids (e.g. "3942"), not Mongo ObjectIds. Posting those
// as questionId makes the API throw CastError ("Invalid identifier in request"). Score them here
// with the same practice rules as the server, and only hit /api/submissions for real DB questions
// or subjective tasks that need AI/heuristic evaluation.
function scoreLocalListeningQuestion(question, { choice, multi, text }) {
  const type = question.type;
  if (type === "mcq-single" || type === "select-missing-word") {
    const selected = Number(choice);
    const correctIndex = Number(question.answer);
    if (!Number.isInteger(correctIndex)) return null;
    const correct = Number.isInteger(selected) && selected === correctIndex;
    return localObjectiveResult(
      correct ? 1 : 0,
      1,
      correct,
      [correct ? "Correct." : "Not quite the right answer."],
      question.options?.[correctIndex]
    );
  }
  if (type === "highlight-incorrect-words") {
    const correctIndexes = question.localIncorrectIndexes || (Array.isArray(question.answer) ? question.answer : []);
    if (!correctIndexes.length) return null;
    const selected = [...new Set((multi || []).map(Number))];
    const correctSet = new Set(correctIndexes);
    let right = 0, wrong = 0;
    for (const s of selected) (correctSet.has(s) ? right++ : wrong++);
    const maxScore = correctSet.size || 1;
    const exact = right === correctSet.size && wrong === 0;
    return localObjectiveResult(
      Math.max(0, right - wrong),
      maxScore,
      exact,
      [`You selected ${right} correct and ${wrong} incorrect option(s).`],
      [...correctSet].map(i => question.options?.[i]).filter(Boolean).join(", ")
    );
  }
  if (type === "write-dictation" && typeof question.answer === "string") {
    const correctWords = normalizeDictation(question.answer).split(" ").filter(Boolean);
    if (!correctWords.length) return null;
    const submittedWords = normalizeDictation(text).split(" ").filter(Boolean);
    const maxScore = Math.max(1, correctWords.length);
    let matches = 0;
    for (let i = 0; i < correctWords.length; i++) if (submittedWords[i] === correctWords[i]) matches++;
    const exact = matches === correctWords.length && submittedWords.length === correctWords.length;
    return localObjectiveResult(
      matches,
      maxScore,
      exact,
      [`${matches} of ${correctWords.length} words matched exactly (case and punctuation are ignored).`],
      question.answer
    );
  }
  return null;
}

// Covers every listening type with authored local content, keyed by sourceGroup first — see
// listeningData/localTranscripts.js for why the stored question often has no transcript of its own.
const getLocalTranscript = localTranscriptFor;

function getLocalAudioUrl(question) {
  // An admin-uploaded clip is stored as /media/questions/audio/... and lives on the API origin.
  if (question?.audioUrl) return mediaUrl(question.audioUrl);
  const match = LOCAL_SUMMARIZE_SPOKEN_TEXT.find(item => item.title === question?.title || String(item.id) === String(question?._id));
  if (!match?.audio?.src) return null;
  return audioUrl("summarize-spoken-text", match.audio.src);
}

function TranscriptModal({ title, text, onClose }) {
  useEffect(() => {
    function onKey(e) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return <div className="modal-overlay" onClick={onClose}>
    <div className="modal-panel detail-panel" role="dialog" aria-modal="true" aria-label="Question transcript" onClick={e => e.stopPropagation()}>
      <div className="modal-head">
        <h3>{title}</h3>
        <IconButton label="Close" icon={<X/>} onClick={onClose}/>
      </div>
      <div className="transcript-panel-content">
        <p>{text}</p>
      </div>
      <div className="modal-actions btn-bar is-end">
        <Button variant="primary" onClick={onClose}>Close</Button>
      </div>
    </div>
  </div>;
}

export function Result({ result, onRetry, retrying }) {
  if (result.evaluationStatus === "FAILED") {
    return <div className="result bad">
      <b>Evaluation failed.</b>
      <p>{result.feedback?.overall || "AI evaluation is temporarily unavailable. Please try again."}</p>
      {onRetry && <Button variant="secondary" className="result__retry" icon={<RefreshCw/>}
        loading={retrying} loadingLabel="Retrying..." onClick={onRetry}>Retry Evaluation</Button>}
    </div>;
  }

  const f = result.feedback || {};
  const methodLabel = f.scoringMethod === "ai" ? "AI Practice Evaluation" : "Heuristic Practice Evaluation";
  const criteriaEntries = f.criteria ? Object.entries(f.criteria) : [];
  const maxScore = result.maxScore || 90;
  const pct = Math.max(0, Math.min(100, Math.round((result.score / maxScore) * 100)));
  const ringColor = pct >= 65 ? "var(--success)" : pct >= 40 ? "var(--warning)" : "var(--danger)";
  // A real, honest read of the actual score — never a separate invented metric — purely a label
  // for the same percentage the ring itself already renders.
  const perfLabel = pct >= 80 ? "Excellent Performance" : pct >= 65 ? "Strong Performance" : pct >= 40 ? "Good Progress" : "Needs More Practice";
  // Only set when the question actually had a stored expected answer the AI compared against
  // (currently Describe Image questions with a model answer on file) — every field below is
  // conditionally rendered, so a question with none of this data (every other type today) renders
  // exactly as before this feature existed.
  const statusLabel = { correct: "Correct", partially_correct: "Partially Correct", incorrect: "Incorrect" }[f.status] || null;
  return <div className="result-panel">
    <div className="score-ring" style={{ "--pct": pct, "--ring-color": ringColor }}><strong>{result.score}</strong><small>/ {maxScore}</small></div>
    <div>
      <span className="result-perf-label" style={{ color: ringColor }}>{perfLabel}</span>
      <h3>{methodLabel}</h3>
      {statusLabel && <div className="feedback-group"><b>Status</b><p>{statusLabel}</p></div>}
      {f.expectedAnswerText && <div className="feedback-group"><b>Expected Answer</b><p>{f.expectedAnswerText}</p></div>}
      {f.studentAnswerText && <div className="feedback-group"><b>Your Answer</b><p>{f.studentAnswerText}</p></div>}
      {!!criteriaEntries.length && <div className="feedback-group"><b>Breakdown</b>{criteriaEntries.map(([key, value]) => <p key={key} style={{textTransform:"capitalize"}}>{key}: {value} / 100</p>)}</div>}
      {!!f.strengths?.length && <div className="feedback-group"><b>Strengths</b>{f.strengths.map((x, i) => <p key={i}><CheckCircle2 size={15} /> {x}</p>)}</div>}
      {!!f.improvements?.length && <div className="feedback-group"><b>Improvements</b>{f.improvements.map((x, i) => <p key={i}>{x}</p>)}</div>}
      {!!f.mistakes?.length && <div className="feedback-group"><b>Mistakes</b>{f.mistakes.map((m, i) => <div key={i} style={{marginBottom:10}}>
        <p style={{textTransform:"capitalize"}}><b>{m.type}</b>{m.studentText ? ` — "${m.studentText}"` : ""}</p>
        <p className="muted">{m.problem}</p>
        {m.correction && <p>Suggested correction: "{m.correction}"</p>}
        {m.explanation && <p className="muted">{m.explanation}</p>}
      </div>)}</div>}
      {f.correctedResponse && <div className="feedback-group"><b>Corrected Answer</b><p>{f.correctedResponse}</p></div>}
      {f.overall && <p className="feedback-overall">{f.overall}</p>}
      {f.note && <p className="muted feedback-note">{f.note}</p>}
      <p className="disclaimer">Practice evaluation — not an official Pearson PTE score.</p>
    </div>
  </div>;
}

export function ObjectiveResult({ result }) {
  const f = result.feedback || {};
  const pct = result.maxScore ? Math.round((result.score / result.maxScore) * 100) : 0;
  return <div className={f.correct ? "result good" : "result bad"}>
    <b>{f.correct ? "Correct!" : "Not quite."}</b>
    <span>Practice score: {result.score} / {result.maxScore} ({pct}%)</span>
    {/* The server already knows the answer key — this is never AI-generated (see B4). Shown only
        when incorrect; "Your answer" is already shown by the caller (e.g. MockResultRow) or is
        visually evident from the disabled, still-selected option in the practice view itself. */}
    {!f.correct && f.correctAnswerText != null && <p className="muted">Correct answer: {f.correctAnswerText}</p>}
    {(f.feedback || []).map((x, i) => <p key={i}>{x}</p>)}
  </div>;
}

// Re-order Paragraphs, drag-to-swap (matching the client-supplied reference screenshots).
//
// Two things are deliberate here. The number on each paragraph is its ORIGINAL position in the
// question, not its current one, so a student can see at a glance which paragraph is which while
// the list moves around them — a running 1..N counter would renumber on every move and tell them
// nothing. And a drop SWAPS the two paragraphs rather than inserting and shifting the rest, which
// is what the reference does and what the user asked for: dropping 4 onto 2 exchanges them and
// leaves every other paragraph where it was.
//
// Dragging is not the only way to do it. HTML5 drag-and-drop does not fire on touch screens and
// is awkward with a keyboard, so the same swap is reachable two other ways: click one paragraph
// then another to exchange them, or focus one and press the arrow keys to walk it up and down.
function ReorderList({ options, order, setOrder, disabled }) {
  const [dragFrom, setDragFrom] = useState(null);
  const [dragOver, setDragOver] = useState(null);
  // The first half of a click-to-swap pair; also what a focused item acts on with the keyboard.
  const [picked, setPicked] = useState(null);

  function swap(a, b) {
    if (a === b || a == null || b == null) return;
    const next = [...order];
    [next[a], next[b]] = [next[b], next[a]];
    setOrder(next);
  }

  function endDrag() { setDragFrom(null); setDragOver(null); }

  function onDrop(pos) {
    // Read from component state rather than dataTransfer: jsdom does not implement dataTransfer,
    // and nothing here needs to survive a drag between windows.
    swap(dragFrom, pos);
    endDrag();
  }

  // Every entry point checks `disabled` itself. draggable={false} stops the browser starting a
  // drag from these items once the answer is in, but it does not stop a drop that began somewhere
  // else from landing here — and a scored answer must not be able to change underneath its score.
  const guard = (fn) => (...args) => { if (!disabled) fn(...args); };

  function onClick(pos) {
    if (disabled) return;
    if (picked == null) { setPicked(pos); return; }
    if (picked !== pos) swap(picked, pos);
    setPicked(null);
  }

  function onKeyDown(e, pos) {
    if (disabled) return;
    if (e.key === "ArrowUp" && pos > 0) { e.preventDefault(); swap(pos, pos - 1); }
    else if (e.key === "ArrowDown" && pos < order.length - 1) { e.preventDefault(); swap(pos, pos + 1); }
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onClick(pos); }
  }

  return <ol className="reorder-list" aria-label="Drag the paragraphs into the correct order">
    {order.map((optIdx, pos) => <li
      key={optIdx}
      className={["reorder-item",
        dragFrom === pos ? "dragging" : "",
        dragOver === pos && dragFrom !== pos ? "drop-target" : "",
        picked === pos ? "picked" : ""].filter(Boolean).join(" ")}
      draggable={!disabled}
      tabIndex={disabled ? -1 : 0}
      role="button"
      aria-label={`Paragraph ${optIdx + 1}, currently in position ${pos + 1} of ${order.length}`}
      aria-grabbed={dragFrom === pos || picked === pos ? "true" : "false"}
      onDragStart={guard(() => setDragFrom(pos))}
      onDragOver={guard((e) => { e.preventDefault(); setDragOver(pos); })}
      onDragLeave={guard(() => setDragOver(cur => (cur === pos ? null : cur)))}
      onDrop={guard((e) => { e.preventDefault(); onDrop(pos); })}
      onDragEnd={guard(endDrag)}
      onClick={() => onClick(pos)}
      onKeyDown={(e) => onKeyDown(e, pos)}
    >
      <span className="reorder-pos">{optIdx + 1})</span>
      <span className="reorder-text">{options[optIdx]}</span>
    </li>)}
  </ol>;
}

// Shared by ReadingTask and ListeningTask — a checkbox-based multi-select for mcq-multiple
// (Phase 17), the same evaluationType: "objective" contract as single-choice, just with an array
// answer. Server remains the sole authority on correctness (scoreMultipleChoice, already existing
// since Phase 9); this only collects the selection.
function MultiChoiceOptions({ options, selected, toggle, disabled }) {
  return <div className="options">{(options || []).map((x, i) => <label className={selected.includes(i) ? "option selected" : "option"} key={i}>
    <input type="checkbox" checked={selected.includes(i)} onChange={() => toggle(i)} disabled={disabled} />{x}
  </label>)}</div>;
}

// Highlight Incorrect Words: a fallback for the rare case a question has no passageSegments (see
// HighlightWordsPassage below, which every current question uses) — renders only the bare
// candidate words with the surrounding sentence text dropped, so the task is still answerable
// rather than crashing. Reuses the exact same selected-indices array and toggle() the
// checkbox-based MultiChoiceOptions uses, so it submits and scores identically either way.
function HighlightWords({ options, selected, toggle, disabled }) {
  return <p className="highlight-words" role="group" aria-label="Click every word that does not match what you heard">
    {(options || []).map((word, i) => <button type="button" key={i}
      className={selected.includes(i) ? "highlight-word selected" : "highlight-word"}
      onClick={() => toggle(i)} disabled={disabled} aria-pressed={selected.includes(i)}>{word}</button>)}
  </p>;
}

// Highlight Incorrect Words — full passage. question.passageSegments interleaves plain text runs
// with each clickable candidate word in reading order; a word segment's `index` is the exact same
// index `selected`/toggle()/scoring already use (see listeningData/shared.js), so this is purely a
// richer rendering of the same selection state, never a new one.
//   - Before submitting: a clicked word gets the existing "selected" (picked) look; toggling the
//     Answer button also reveals the true incorrect words in green as a preview, without touching
//     the student's own selection.
//   - After submitting: a correctly-caught word turns green, a wrongly-picked word keeps the red
//     "selected" look with an added "×", and a missed incorrect word gets a plain outline with the
//     word the audio actually said appended after it.
// `answerIndexes` is which words were actually wrong in the recording, as a Set. It used to be
// read off each segment's own `isIncorrect` flag, but that flag is the scoring key and no longer
// reaches the browser before an attempt is graded — so with it gone, every branch below that
// depended on it stopped firing and the only reachable outcome was "wrong pick", painting all of
// a student's selections red and none of the right answers green. The server sends the indices
// back with the score instead, which is also why this stays empty until there is a result.
function HighlightWordsPassage({ segments, selected, toggle, disabled, showAnswer, corrections, answerIndexes, revealCorrectness = true }) {
  const isAnswer = (index) => answerIndexes.has(index);
  return <p className="highlight-words highlight-words-passage" role="group" aria-label="Click every word that does not match what you heard">
    {segments.map((segment, i) => {
      if (segment.type === "text") return <span key={i}>{segment.value}</span>;
      const isSelected = selected.includes(segment.index);
      let className = "highlight-word";
      let marker = null;
      let suffix = null;
      if (disabled && !revealCorrectness) {
        // Mock test: the answer is locked but the verdict is withheld until the whole test is
        // finished, so a submitted pick keeps the same neutral accent it had before submitting.
        // Showing green and red here would mark the paper in front of the student mid-exam.
        if (isSelected) className += " picked";
      } else if (disabled) {
        if (isAnswer(segment.index) && isSelected) {
          className += " correct-caught";
          marker = "✓ ";
        } else if (isAnswer(segment.index) && !isSelected) {
          // Always shown in the same green as a caught answer — a missed one is still the correct
          // answer, and the student should see it plainly rather than a muted "you missed this"
          // box, especially when every one of their own picks turned out wrong.
          className += " correct-caught";
          suffix = <span className="highlight-word-answer"> (Answer: {corrections[segment.index]})</span>;
        } else if (isSelected) {
          className += " wrong-pick";
          marker = "✕ ";
        }
      } else if (isSelected) {
        // Picked, not yet graded — a neutral accent color, not red/green, since the student
        // doesn't know yet whether this guess is right. Only resolves to a color that means
        // something (correct-caught green, wrong-pick red) once `disabled` above is true.
        className += " picked";
      } else if (showAnswer && isAnswer(segment.index)) {
        className += " reveal";
      }
      return <Fragment key={i}>
        <button type="button" className={className} onClick={() => toggle(segment.index)} disabled={disabled} aria-pressed={isSelected}>
          {marker}{segment.text}
        </button>
        {suffix}
      </Fragment>;
    })}
  </p>;
}

// Reading & Writing: Fill in the Blanks — one dropdown per blank, each with its own options,
// rendered inline so the passage still reads as prose. `content` is the stored passage: text
// parts verbatim, blank parts carrying their own option list.
//
// After scoring, every blank is marked where it sits rather than in a list underneath: a wrong
// pick turns red with a cross and is followed by the word it should have been, a right one turns
// green with a tick. `correctIndexes` arrives with the score — the question itself withholds its
// answer key until then, so before submitting there is nothing to mark.
function DropdownBlanks({ content, values, setValues, disabled, correctIndexes }) {
  let blankNumber = -1;
  return <p className="passage dropdown-blanks">
    {(content || []).map((part, i) => {
      if (part.type !== "blank") return <span key={i}>{part.value}</span>;
      blankNumber += 1;
      const position = blankNumber;
      const picked = values[position];
      const expected = correctIndexes?.[position];
      const graded = disabled && expected !== undefined && expected !== null;
      const isRight = graded && Number(picked) === Number(expected);
      const className = !graded ? "dropdown-blank" : isRight ? "dropdown-blank is-right" : "dropdown-blank is-wrong";
      return <Fragment key={i}>
        <span className={className}>
          {graded && <span className="dropdown-blank-mark">{isRight ? "✓" : "✕"}</span>}
          {/* A custom listbox rather than a <select>: an <option> cannot be styled to match the
              product, and the native control drew its own focus border in the system accent
              colour. The not-yet-chosen state is simply a null value — the blank reads empty
              until the student picks, so Submit cannot enable on an answer nobody chose, and no
              placeholder row has to be hidden from the list to achieve it. */}
          <BlankSelect
            options={part.options || []}
            value={picked ?? null}
            onChange={next => setValues(current => current.map((value, index) =>
              index === position ? next : value))}
            disabled={disabled}
            label={`Blank ${position + 1}`}
          />
        </span>
        {graded && <span className="dropdown-blank-answer"> (Answer: {part.options?.[expected]})</span>}
      </Fragment>;
    })}
  </p>;
}

// Fill in the Blanks — Drag and Drop (Phase 20, Part 6): question.passage carries the text with
// N "____" blanks; question.options is the draggable word pool (may include decoy words never
// used). `placement` is an array of length N — placement[i] is the pool index filling blank i, or
// null if empty. Real HTML5 drag-and-drop is layered on top of a click-to-select-then-click-to-
// place interaction that is the primary path — every blank and every word is a native <button>,
// so the whole thing is keyboard-operable (Tab + Enter/Space) without a separate code path.
//
// `correctWords` (Phase 24 — UI redesign to match a client-supplied reference screenshot): one
// correct word per blank, in passage order — only ever passed in once `disabled` (i.e. `result`
// exists), derived from the just-submitted grading result's own `correctAnswerText`. This is
// deliberate, not a shortcut: `question.answer` itself is never sent to the browser before a
// submission for ANY objective question type, on standalone practice or Mock Test alike (see
// STUDENT_SAFE_FIELDS in routes/questions.js — the answer key would otherwise be readable straight
// out of the network tab). Revealing it only from the student's own scored result, after they've
// submitted, is exactly the boundary ObjectiveResult already relies on elsewhere in this file.
function DragFillBlanks({ passage, options, placement, setPlacement, disabled, correctWords, showAnswer, wrongOnly }) {
  const [selectedPool, setSelectedPool] = useState(null);
  const segments = passage.split("____");
  const blankCount = segments.length - 1;
  const usedPoolIdx = new Set(placement.filter(v => v !== null && v !== undefined));
  const poolIndices = options.map((_, i) => i).filter(i => !usedPoolIdx.has(i));

  function placeAt(blankIdx, poolIdx) {
    if (disabled) return;
    const next = [...placement];
    next[blankIdx] = poolIdx;
    setPlacement(next);
    setSelectedPool(null);
  }
  function clearBlank(blankIdx) {
    if (disabled) return;
    const next = [...placement];
    next[blankIdx] = null;
    setPlacement(next);
  }
  function onBlankActivate(blankIdx) {
    if (disabled) return;
    if (placement[blankIdx] !== null && placement[blankIdx] !== undefined) { clearBlank(blankIdx); return; }
    if (selectedPool !== null) placeAt(blankIdx, selectedPool);
  }
  function onWordActivate(poolIdx) {
    if (disabled) return;
    setSelectedPool(prev => (prev === poolIdx ? null : poolIdx));
  }
  function onDrop(e, blankIdx) {
    e.preventDefault();
    if (disabled) return;
    const poolIdx = Number(e.dataTransfer.getData("text/plain"));
    if (Number.isInteger(poolIdx)) placeAt(blankIdx, poolIdx);
  }

  return <div className="drag-fill">
    <p className="passage drag-fill-passage">
      {segments.map((seg, i) => {
        const isFilled = placement[i] !== null && placement[i] !== undefined;
        const correctWord = correctWords?.[i];
        const isCorrect = isFilled && correctWord !== undefined && options[placement[i]] === correctWord;
        const isIncorrect = isFilled && correctWord !== undefined && options[placement[i]] !== correctWord;
        let className = isFilled ? "drag-fill-blank filled" : "drag-fill-blank";
        if (disabled && correctWords) className += isCorrect ? " correct" : isIncorrect ? " incorrect" : "";
        // With "Wrong blanks only" on, a blank the student already got right stays quiet — the
        // hint is only useful for the ones still worth reviewing.
        const showHint = showAnswer && correctWord !== undefined && !(wrongOnly && isCorrect);
        return <Fragment key={i}>
          {seg}
          {i < blankCount && <Fragment>
            <button type="button"
              className={className}
              onClick={() => onBlankActivate(i)} onDragOver={e => e.preventDefault()} onDrop={e => onDrop(e, i)} disabled={disabled}
              aria-label={isFilled
                ? `Blank ${i + 1}: ${options[placement[i]]}. Activate to clear it.`
                : `Blank ${i + 1}: empty. Select a word below, then activate this blank to place it.`}>
              {isFilled ? options[placement[i]] : "＿＿＿＿"}
            </button>
            {showHint && <span className="highlight-word-answer"> (Answer: {correctWord})</span>}
          </Fragment>}
        </Fragment>;
      })}
    </p>
    <div className="drag-fill-pool" role="listbox" aria-label="Available words">
      {poolIndices.map(i => <button type="button" key={i} draggable={!disabled}
        onDragStart={e => e.dataTransfer.setData("text/plain", String(i))}
        className={selectedPool === i ? "drag-fill-chip selected" : "drag-fill-chip"}
        onClick={() => onWordActivate(i)} disabled={disabled} aria-pressed={selectedPool === i}>{options[i]}</button>)}
      {!poolIndices.length && <span className="muted" style={{fontSize:12}}>All words placed.</span>}
    </div>
  </div>;
}

/**
 * PTE Core Mock Test only (pages/CoreMock.jsx), when a Reading or Listening timer runs out or the test
 * is finished: a SAVED draft (a question not on screen) as the submission its task's own Submit
 * button would send, or null when the draft is not a complete answer. "Complete" is each task's own
 * canSubmit rule (ReadingTask / ListeningTask below, Writing's submit()); the fields are the ones
 * their submit() sends. Nothing is sent here — the caller submits through the same api.submit().
 */
export function mockDraftSubmission(question, answer, testSessionId) {
  if (!question?._id || !testSessionId || answer === undefined || answer === null) return null;
  const { section, type } = question;
  const filled = value => value !== null && value !== undefined;
  let complete = false;
  let transcript = null;
  if (section === "reading") {
    if (type === "reorder") complete = Array.isArray(answer) && answer.length > 0;
    else if (type === "mcq-multiple") complete = Array.isArray(answer) && answer.length > 0;
    else if (type === "fib-dropdown") complete = Array.isArray(answer) && answer.length > 0 && answer.every(filled);
    else if (type === "fill-blanks-dragdrop") complete = Array.isArray(answer) && answer.length > 0 && answer.every(filled);
    else complete = answer !== "";
  } else if (section === "writing") {
    // As Writing's own Submit: some text, within the task's character cap; sent with its transcript.
    const limit = TASK_CHAR_LIMITS[type] ?? null;
    complete = typeof answer === "string" && answer.trim() !== "" && (limit === null || countCharacters(answer) <= limit);
    if (complete) transcript = answer;
  } else if (section === "listening") {
    if (type === "fill-blanks-typed") complete = Array.isArray(answer) && answer.length > 0 && answer.every(value => typeof value === "string" && value.trim());
    else if (["mcq-single", "select-missing-word"].includes(type)) complete = answer !== "";
    else if (["mcq-multiple", "highlight-incorrect-words"].includes(type)) complete = Array.isArray(answer) && answer.length > 0;
    else {
      // Free text (Summarize Spoken Text, Write From Dictation): sent with its transcript, as submit() does.
      complete = typeof answer === "string" && answer.trim() !== "";
      if (complete) transcript = answer;
    }
  }
  if (!complete) return null;
  const form = new FormData();
  form.append("section", section);
  form.append("type", type);
  form.append("answer", JSON.stringify(answer));
  if (transcript !== null) form.append("transcript", transcript);
  form.append("questionId", question._id);
  form.append("testSessionId", testSessionId);
  return form;
}

// `mockNextRef` (PTE Core Mock Test only, pages/CoreMock.jsx): what the mock's Next button does
// first — submit a complete answer, keep a partly completed one as a saved draft, and pass over an
// untouched question without sending anything.
// `mockLocked` (PTE Core Mock Test only): the section's time is over — the question is read-only.
export function ReadingTask({ question, testSessionId, onAnswered, existingResult, savedDraft, onSaveDraft, mockNextRef, mockLocked = false }) {
  const [choice, setChoice] = useState("");
  const [multi, setMulti] = useState([]);
  // Seeded from the question itself, not null. The effect below re-seeds it on every question
  // change, but effects run after the first render, and Re-order Paragraphs reads order.map()
  // during that render — starting at null threw there and took the whole reading task down, so
  // no re-order question ever rendered. Harmless for the other types, which ignore `order`.
  const [order, setOrder] = useState(() => (question?.options || []).map((_, i) => i));
  // Whether the student has arranged the paragraphs (or a saved/submitted order was restored). The
  // starting order always counts as complete, so without this the mock's Next would submit an
  // order the student never chose.
  const [orderTouched, setOrderTouched] = useState(false);
  const mockNextAction = useRef(null);
  useMockNext(mockNextRef, () => (mockNextAction.current ? mockNextAction.current() : true));
  const [dragPlacement, setDragPlacement] = useState(null);
  // One chosen option index per blank, in passage order; null until the student picks.
  const [dropdownValues, setDropdownValues] = useState([]);
  const [result, setResult] = useState(() => existingResult || null);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  // Fill in the Blanks (Drag & Drop) only (Phase 24 — UI redesign to match a client-supplied
  // reference screenshot): an "Answer" hint toggle and a "Wrong blanks only" filter on top of it,
  // both no-ops unless correctAnswer below is non-null (i.e. never in Mock Test).
  // A mock withholds every verdict until the test is finished; standalone practice marks each
  // answer immediately, which is the point of practising.
  const revealCorrectness = !testSessionId;
  const [showAnswer, setShowAnswer] = useState(false);
  const [wrongOnly, setWrongOnly] = useState(false);

  useEffect(() => {
    const isReorderQ = question?.type === "reorder";
    const isMultiQ = question?.type === "mcq-multiple";
    const isDragFillQ = question?.type === "fill-blanks-dragdrop";
    const blankCount = isDragFillQ ? (question.passage?.match(/____/g) || []).length : 0;
    // A submitted answer wins; a saved draft is the fallback. Only the submitted one sets
    // `result`, because that is what locks the question — a draft stays editable by design.
    const seeded = existingResult || savedDraft;
    const submittedAnswer = existingResult ? existingResult.answer : savedDraft?.answer;
    // Revisiting an already-answered question shows its real stored result — never re-scored,
    // never re-sent to AI — instead of a blank form, with the selection/order seeded from what
    // was actually submitted so the disabled options visually show the real answer (the same
    // convention ObjectiveResult relies on for a fresh submission).
    //
    // This is now a MOCK-TEST concern. A mock allows one attempt per question and the server
    // rejects a second (409 DUPLICATE_SUBMISSION), so moving back to an answered question has to
    // show what was answered; a blank form would look like the answer had been lost. Standalone
    // practice is the opposite case — unlimited retries — and deliberately passes nothing here,
    // so reopening a practice question starts clean.
    setChoice(seeded && !isReorderQ && !isMultiQ && !isDragFillQ && submittedAnswer !== undefined ? submittedAnswer : "");
    setMulti(seeded && isMultiQ && Array.isArray(submittedAnswer) ? submittedAnswer : []);
    setOrder(isReorderQ ? (seeded && Array.isArray(submittedAnswer) ? submittedAnswer : (question.options || []).map((_, i) => i)) : null);
    setOrderTouched(Boolean(isReorderQ && seeded && Array.isArray(submittedAnswer)));
    setDragPlacement(isDragFillQ ? (seeded && Array.isArray(submittedAnswer) ? submittedAnswer : Array(blankCount).fill(null)) : null);
    const dropdownCount = (question?.content || []).filter(part => part?.type === "blank").length;
    setDropdownValues(seeded && Array.isArray(submittedAnswer) && dropdownCount
      ? submittedAnswer
      : Array(dropdownCount).fill(null));
    setResult(existingResult || null);
    setShowAnswer(false);
    setWrongOnly(false);
  }, [question?._id]);

  if (!question) return <div className="panel task-main narrow"><Empty text="No reading question is available in the library for this task yet." /></div>;
  // Inputs are locked once the answer is submitted, or (mock only) once the section's time is over.
  const locked = Boolean(result) || mockLocked;
  const isReorder = question.type === "reorder";
  const isMulti = question.type === "mcq-multiple";
  const isDragFill = question.type === "fill-blanks-dragdrop";
  const isDropdownBlanks = question.type === "fib-dropdown";
  // Only ever populated once `result` exists (i.e. after this question's own submission has been
  // scored) — see the comment above DragFillBlanks for why `question.answer` itself is never
  // available here pre-submission, on standalone practice or Mock Test alike.
  const dragFillCorrectWords = isDragFill && result?.feedback?.correctAnswerText
    ? result.feedback.correctAnswerText.split(", ")
    : null;

  function toggleMulti(i) { setMulti(prev => prev.includes(i) ? prev.filter(x => x !== i) : [...prev, i]); }

  function resetQuestion() {
    const isReorderQ = question?.type === "reorder";
    const isDragFillQ = question?.type === "fill-blanks-dragdrop";
    const blankCount = isDragFillQ ? (question.passage?.match(/____/g) || []).length : 0;
    setChoice("");
    setMulti([]);
    setOrder(isReorderQ ? (question.options || []).map((_, i) => i) : null);
    setOrderTouched(false);
    setDragPlacement(isDragFillQ ? Array(blankCount).fill(null) : null);
    // Counted from `content`, so the array keeps its length and every dropdown returns to the
    // unchosen placeholder. Clearing it to [] instead would leave the selects rendering their
    // previous words, because each reads values[position] and undefined is not a reset.
    const dropdownCount = (question?.content || []).filter(part => part?.type === "blank").length;
    setDropdownValues(Array(dropdownCount).fill(null));
    setResult(null);
    setBusy(false);
    setShowAnswer(false);
    setWrongOnly(false);
  }

  function currentAnswer() {
    return isReorder ? order : isMulti ? multi : isDragFill ? dragPlacement : isDropdownBlanks ? dropdownValues : choice;
  }

  function saveDraft() {
    onSaveDraft?.({ answer: currentAnswer() });
    toast.success("Answer saved. You can change it until you submit.");
  }

  // Resolves true once the answer is submitted, false otherwise (callers that ignore it are unchanged).
  async function submit() {
    setBusy(true);
    const f = new FormData();
    f.append("section", "reading");
    f.append("type", question.type);
    f.append("answer", JSON.stringify(currentAnswer()));
    if (question._id) f.append("questionId", question._id);
    if (testSessionId) f.append("testSessionId", testSessionId);
    try {
      const d = await api.submit(f);
      setResult(d.submission);
      onAnswered?.(d.submission);
      // A mock shows nothing else on submit — no score, no verdict — so without this the only
      // signal is the button quietly disappearing.
      if (testSessionId) toast.success("Question submitted.");
      return true;
    } catch (e) { toast.error(e.message); return false; } finally { setBusy(false); }
  }

  const canSubmit = isReorder ? !!order : isMulti ? multi.length > 0
    : isDropdownBlanks ? dropdownValues.length > 0 && dropdownValues.every(v => v !== null && v !== undefined)
    : isDragFill ? !!dragPlacement && dragPlacement.every(v => v !== null && v !== undefined)
    : choice !== "";

  // The mock's Next button (see mockNextRef above). Only moves on once a submit has gone through.
  mockNextAction.current = async () => {
    if (result || mockLocked) return true; // submitted, or time over (read-only): just move on
    if (busy) return "busy"; // a submit is already on its way (Finish Test waits for it)
    const attempted = isReorder ? orderTouched
      : isMulti ? multi.length > 0
      : isDropdownBlanks ? dropdownValues.some(v => v !== null && v !== undefined)
      : isDragFill ? (dragPlacement || []).some(v => v !== null && v !== undefined)
      : choice !== "";
    if (!attempted) return true;
    if (canSubmit) return submit();
    // Partly answered (some blanks still empty): kept as a saved draft, exactly like Save.
    onSaveDraft?.({ answer: currentAnswer() });
    return true;
  };

  return <div className="task-layout">
    <section className="panel task-main">
    <div className="task-meta"><span className="chip">Reading</span><span>Timed practice</span></div>
    <h2>{question.title}</h2>
    <p className="instruction">{question.prompt}</p>
    {/* Only for types that do NOT render the passage themselves. Drag & Drop lays the passage out
        around its drop targets, and fib-dropdown rebuilds it from `content` with the blanks inline
        — for either, showing question.passage here prints the same sentence a second time. */}
    {question.passage && !isDragFill && !isDropdownBlanks && <div className="passage">{question.passage}</div>}
    {isDropdownBlanks
      ? <DropdownBlanks content={question.content} values={dropdownValues} setValues={setDropdownValues}
          disabled={locked} correctIndexes={revealCorrectness ? result?.feedback?.correctIndexes : undefined} />
      : isReorder
      ? <ReorderList options={question.options} order={order} setOrder={next => { setOrderTouched(true); setOrder(next); }} disabled={locked} />
      : isMulti
      ? <MultiChoiceOptions options={question.options} selected={multi} toggle={toggleMulti} disabled={locked} />
      : isDragFill
      ? (dragPlacement && <DragFillBlanks passage={question.passage} options={question.options} placement={dragPlacement} setPlacement={setDragPlacement} disabled={locked}
          correctWords={revealCorrectness ? dragFillCorrectWords : null} showAnswer={showAnswer} wrongOnly={wrongOnly} />)
      : <div className="options">{(question.options || []).map((x, i) => <label className={String(choice) === String(i) ? "option selected" : "option"} key={i}>
          <input type="radio" checked={String(choice) === String(i)} onChange={() => setChoice(i)} disabled={locked} />{x}
        </label>)}</div>}
    {/* A mock withholds the verdict: the score, the correct answer and whether this was right
        are all shown on the results screen once the whole test is finished. Standalone practice
        marks each answer immediately, which is the point of practising. */}
    {result && !testSessionId && <ObjectiveResult result={result} />}
    {/* One row, both buttons — Submit used to float right while Re-do sat in its own block below,
        which is what put the two on different baselines. Re-do is standalone-practice only (Mock
        Test's timed, one-attempt-per-question flow is gated on testSessionId). */}
    <div className="task-actions">
      {!testSessionId && <Button variant="secondary" icon={<RotateCcw/>} onClick={resetQuestion} disabled={busy}>Re-do</Button>}
      {!locked && onSaveDraft && <Button variant="secondary" icon={<Save/>} onClick={saveDraft} disabled={!canSubmit || busy}>Save</Button>}
      {!locked && <Button variant="primary" onClick={submit}
        loading={busy} loadingLabel="Submitting..." disabled={!canSubmit}>Submit Answer</Button>}
    </div>
    {/* Drag & Drop only, and only once this question has actually been scored (dragFillCorrectWords
        is null pre-submission — see the comment on it above). Matches the reference screenshot's
        "Answer" / "Wrong blanks only" toggles: the first reveals each blank's correct word inline
        (and the numbered list below); the second quiets that reveal for blanks already answered
        correctly so only the ones worth reviewing stay visible. */}
    {isDragFill && revealCorrectness && dragFillCorrectWords && <>
      <div className="drag-fill-toggles">
        <Button variant="tertiary" size="sm" className="answer-toggle"
          icon={showAnswer ? <EyeOff/> : <Eye/>} onClick={() => setShowAnswer(v => !v)}>
          {showAnswer ? "Hide Answer" : "Answer"}
        </Button>
        <label className="drag-fill-wrong-only">
          <input type="checkbox" checked={wrongOnly} onChange={e => setWrongOnly(e.target.checked)} /> Wrong blanks only
        </label>
      </div>
      {showAnswer && <div className="answer-reveal">
        <b>Answer</b>
        <p>{dragFillCorrectWords.map((w, i) => `${i + 1}.${w}`).join(", ")}</p>
      </div>}
    </>}
    </section>
    <TaskTips type={question.type} section="reading" note={OBJECTIVE_SCORING_NOTE}/>
  </div>;
}

// `mockNextRef`: as for ReadingTask — the PTE Core Mock Test's Next button submits a complete
// answer first, keeps a partly completed one as a saved draft, and sends nothing for an untouched one.
export function ListeningTask({ question, testSessionId, onAnswered, existingResult, savedDraft, onSaveDraft, mockNextRef, mockLocked = false }) {
  const mockNextAction = useRef(null);
  useMockNext(mockNextRef, () => (mockNextAction.current ? mockNextAction.current() : true));
  const [choice, setChoice] = useState("");
  const [multi, setMulti] = useState([]);
  const [blankValues, setBlankValues] = useState([]);
  const [text, setText] = useState("");
  const [result, setResult] = useState(() => existingResult || null);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [showTranscript, setShowTranscript] = useState(false);
  // A mock withholds every verdict until the test is finished; standalone practice marks each
  // answer immediately, which is the point of practising.
  const revealCorrectness = !testSessionId;
  const [showAnswer, setShowAnswer] = useState(false);
  const transcriptText = getLocalTranscript(question);
  const audioUrl = getLocalAudioUrl(question);

  useEffect(() => {
    // mcq-single, fill-blanks, and select-missing-word are all mechanically the same "pick one
    // option" shape for listening — only the task framing differs, which the prompt/instructions
    // already convey.
    const isChoiceQ = ["mcq-single", "select-missing-word"].includes(question?.type);
    const isMultiQ = ["mcq-multiple", "highlight-incorrect-words"].includes(question?.type);
    // A submitted answer wins; a saved draft is the fallback. Only the submitted one sets
    // `result`, because that is what locks the question — a draft stays editable by design.
    const seeded = existingResult || savedDraft;
    const submittedAnswer = existingResult ? existingResult.answer : savedDraft?.answer;
    // Same reopened-completed-question behavior as ReadingTask (Phase 19, Part 10) — seeded from
    // the stored submission, never re-evaluated.
    setChoice(seeded && isChoiceQ && submittedAnswer !== undefined ? submittedAnswer : "");
    setMulti(seeded && isMultiQ && Array.isArray(submittedAnswer) ? submittedAnswer : []);
    // Counted from the passage's own ____ markers. It used to be counted from localBlankAnswers,
    // which is derived from the answer key and so is empty now that the key stays on the server.
    const blankCount = (question?.passage?.match(/____/g) || []).length;
    setBlankValues(Array.from({ length: blankCount }, (_, index) =>
      Array.isArray(submittedAnswer) ? submittedAnswer[index] || "" : ""));
    setText(seeded && !isChoiceQ && !isMultiQ ? (existingResult?.transcript || (typeof submittedAnswer === "string" ? submittedAnswer : "")) : "");
    setResult(existingResult || null);
  }, [question?._id]);

  if (!question) return <div className="panel task-main narrow"><Empty text="No listening question is available in the library for this task yet." /></div>;
  // Keyed on the type alone. It used to also require localBlankAnswers to be a populated array,
  // which silently stopped matching once the answer key was removed from what the browser is
  // sent — leaving these questions rendering as one free-text box instead of a field per blank.
  // Inputs are locked once the answer is submitted, or (mock only) once this question's time is over.
  const locked = Boolean(result) || mockLocked;
  const isTypedBlanks = question.type === "fill-blanks-typed";
  const isChoice = ["mcq-single", "select-missing-word"].includes(question.type);
  const isHighlight = question.type === "highlight-incorrect-words";
  const isMulti = question.type === "mcq-multiple" || isHighlight;
  const isFreeText = !isChoice && !isMulti && !isTypedBlanks;

  // An objective question's scoring key never reaches the browser before submission — see the
  // note on STUDENT_SAFE_FIELDS in routes/questions.js — so the reveal is whatever the server
  // returned when it scored the attempt. This is the same rule Reading's drag-and-drop already
  // follows, and it is why the Answer button below only appears once there is a result: before
  // that there is genuinely nothing to show, and the old code was filling the gap with the
  // answer key the question itself used to carry.
  // A subjective task (Summarize Spoken Text) is different: its `answer` is a reference answer,
  // not a scoring key, so it is never stripped and can be shown at any point.
  const answerText =
    result?.feedback?.correctAnswerText ||
    (question.evaluationType === "subjective" ? question.answer || transcriptText : "");

  // Which word the recording actually used, per incorrect word, shown inline once the attempt has
  // been scored. Built from the same server-returned list as answerText, pairing each correct
  // index with its word in order — the question no longer carries that mapping, by design.
  // Which words were actually wrong in the recording, and what the recording said in their
  // place. Both come back with the score: the question itself withholds its key until the
  // attempt has been graded, so before that these are deliberately empty and the passage shows
  // no colour at all.
  const highlightAnswerIndexes = new Set(
    isHighlight && Array.isArray(result?.feedback?.correctIndexes) ? result.feedback.correctIndexes : []
  );
  // Sent by the scorer as {wordIndex: "what the recording actually said"}. Pairing it up on the
  // client from the joined answer text would have shown the student the wrong word they can
  // already see in the passage, rather than the right one they missed.
  const highlightCorrections = (isHighlight && result?.feedback?.corrections) || {};

  function toggleMulti(i) { setMulti(prev => prev.includes(i) ? prev.filter(x => x !== i) : [...prev, i]); }

  // Listening's bundled local content (every type here, per LOCAL_LISTENING_QUESTIONS) has no
  // real Question document, so the server has no answer key to score it against — these results
  // are computed client-side and shown instantly (unchanged). What was missing is any durable
  // record of the attempt at all, which is why a "Done" question always reverted to "Undone"
  // after a reload: /submissions/history had nothing to find. This persists the exact
  // already-shown result in the background, tagged with the question's own local id, so history
  // can match it back up — never awaited, never able to change or block what's already on screen.
  function persistLocalResult(localResult, answerValue) {
    if (testSessionId) return;
    const f = new FormData();
    f.append("section", "listening");
    f.append("type", question.type);
    f.append("localQuestionId", question._id);
    f.append("answer", JSON.stringify(answerValue));
    f.append("localResult", JSON.stringify({ score: localResult.score, maxScore: localResult.maxScore, feedback: localResult.feedback }));
    api.submit(f).catch(() => {
      // Best-effort progress sync only — the result the student already sees came from the local
      // computation above and is entirely unaffected by this failing.
    });
  }

  async function submit() {
    // Typed blanks used to be graded here in the browser, because the questions lived in a
    // bundled file the server knew nothing about. They are real questions in the bank now, with
    // their own server-side scorer (scoreTypedBlanks), so the typed words are submitted and the
    // score comes back from the server like every other objective task — the client no longer
    // holds the answer key, nor decides the mark.
    const persisted = isPersistedQuestionId(question._id);
    if (!persisted && !testSessionId) {
      const localResult = scoreLocalListeningQuestion(question, { choice, multi, text });
      if (localResult) {
        setResult(localResult);
        onAnswered?.(localResult);
        persistLocalResult(localResult, isChoice ? choice : isMulti ? multi : text);
        return true;
      }
    }
    setBusy(true);
    const f = new FormData();
    f.append("section", "listening");
    f.append("type", question.type);
    f.append("answer", JSON.stringify(currentAnswer()));
    if (isFreeText) f.append("transcript", text);
    if (persisted) f.append("questionId", question._id);
    else if (!testSessionId) f.append("localQuestionId", question._id);
    if (testSessionId) f.append("testSessionId", testSessionId);
    try {
      const d = await api.submit(f);
      setResult(d.submission);
      onAnswered?.(d.submission);
      // A mock shows nothing else on submit — no score, no verdict — so without this the only
      // signal is the button quietly disappearing.
      if (testSessionId) toast.success("Question submitted.");
      return true;
    } catch (e) { toast.error(e.message); return false; } finally { setBusy(false); }
  }

  function currentAnswer() {
    return isTypedBlanks ? blankValues : isChoice ? choice : isMulti ? multi : text;
  }

  function saveDraft() {
    onSaveDraft?.({ answer: currentAnswer() });
    toast.success("Answer saved. You can change it until you submit.");
  }

  async function retry() {
    setRetrying(true);
    try { setResult((await api.retryEvaluation(result._id)).submission); }
    catch (e) { toast.error(e.message); }
    finally { setRetrying(false); }
  }

  function resetQuestion() {
    setChoice("");
    setMulti([]);
    // Counted from the passage's own ____ markers, matching how the mount effect seeds it.
    // Reading it off localBlankAnswers emptied the array instead, because that is derived from
    // the answer key and the key no longer reaches the browser — which also enabled Submit, since
    // [].every() is true.
    setBlankValues(Array((question?.passage?.match(/____/g) || []).length).fill(""));
    setText("");
    setResult(null);
    setBusy(false);
    setRetrying(false);
    setShowAnswer(false);
  }

  // The length check matters: `[].every(...)` is true, so an empty array would read as "every
  // blank is filled" and enable Submit on a question with nothing typed in it.
  // Per-task character cap, counted without whitespace — see practice/answerLimits.js. Enforced
  // on the way in because maxLength counts every character, including the spaces this does not.
  const charLimit = TASK_CHAR_LIMITS[question?.type] ?? null;
  const charCount = countCharacters(text);
  function changeText(next) {
    if (charLimit === null || countCharacters(next) <= charLimit || next.length < text.length) {
      setText(next);
    }
  }

  const canSubmit = isTypedBlanks ? blankValues.length > 0 && blankValues.every(value => value.trim())
    : isChoice ? choice !== "" : isMulti ? multi.length > 0 : !!text.trim();

  // The mock's Next button (see mockNextRef above). Only moves on once a submit has gone through.
  mockNextAction.current = async () => {
    if (result || mockLocked) return true; // submitted, or time over (read-only): just move on
    if (busy) return "busy"; // a submit is already on its way (Finish Test waits for it)
    const attempted = isTypedBlanks ? blankValues.some(value => typeof value === "string" && value.trim())
      : isChoice ? choice !== "" : isMulti ? multi.length > 0 : !!text.trim();
    if (!attempted) return true;
    if (canSubmit) return submit();
    // Partly answered (some blanks still empty): kept as a saved draft, exactly like Save.
    onSaveDraft?.({ answer: currentAnswer() });
    return true;
  };

  return <div className="task-layout">
    <section className="panel task-main">
    <div className="task-meta"><span className="chip">Listening</span><span>Audio practice</span></div>
    <h2>{question.title}</h2>
    <p className="instruction">{question.prompt}</p>
    {audioUrl && <audio className="audio" controls src={audioUrl} />}
    {/* Three different situations, and saying the wrong one is worse than saying nothing.
        For a task whose transcript IS the answer, it is withheld on purpose and saying "none has
        been added" would tell the student the question is broken. The other two cases are a
        transcript that exists and one that genuinely does not. */}
    {transcriptText
      ? <Button variant="secondary" className="task-inline-action" icon={<FileText/>}
          onClick={() => setShowTranscript(true)}>Transcript</Button>
      : TRANSCRIPT_IS_ANSWER.has(question.type)
        ? <p className="muted task-inline-action">The transcript is the answer here, so it is shown with your result.</p>
        : <p className="muted task-inline-action">No transcript has been added for this question yet.</p>}
    {/* Listening Fill in the Blanks needs the blanked sentence itself visible to read along with
        the audio — ReadingTask has always shown its passage; this was the one place Listening
        never did. Harmless no-op for every other listening type, which never sets a passage. */}
    {isTypedBlanks
      ? <ListeningFillBlanks passage={question.passage} values={blankValues} setValues={setBlankValues} disabled={locked} maxLength={BLANK_CHAR_LIMITS[question.type] ?? BLANK_MAX_LENGTH} />
      : question.passage && <div className="passage">{question.passage}</div>}
    {isTypedBlanks ? null : isChoice
      ? <div className="options">{(question.options || []).map((x, i) => <label className={String(choice) === String(i) ? "option selected" : "option"} key={i}>
          <input type="radio" checked={String(choice) === String(i)} onChange={() => setChoice(i)} disabled={locked} />{x}
        </label>)}</div>
      : isHighlight
      ? (Array.isArray(question.passageSegments)
          ? <HighlightWordsPassage segments={question.passageSegments} selected={multi} toggle={toggleMulti} disabled={locked} showAnswer={showAnswer} corrections={highlightCorrections} answerIndexes={highlightAnswerIndexes} revealCorrectness={revealCorrectness} />
          : <HighlightWords options={question.options} selected={multi} toggle={toggleMulti} disabled={locked} />)
      : isMulti
      ? <MultiChoiceOptions options={question.options} selected={multi} toggle={toggleMulti} disabled={locked} />
      : <div className="typed-answer">
          <textarea className="answer-area compact" value={text} onChange={e => changeText(e.target.value)}
            placeholder="Type your response..." disabled={locked} maxLength={ANSWER_MAX_LENGTH}/>
          {charLimit !== null && !result && (
            <p className={charCount >= charLimit ? "typed-answer__count is-full" : "typed-answer__count"}>
              {/* Write From Dictation only: a live word count, counted the way Email Writing counts.
                  Informational — it adds no word limit. */}
              {question.type === "write-dictation" && !testSessionId && <>
                <span className="num-mono" data-testid="dictation-word-count">{countWords(text)}</span> words ·{" "}
              </>}
              <span className="num-mono">{charCount}</span>/{charLimit} characters
              {charCount >= charLimit && " — limit reached. Spaces are not counted."}
            </p>
          )}
        </div>}
    {/* Withheld during a mock — see the matching note in ReadingTask. */}
    {result && !testSessionId && (question.evaluationType === "objective"
      ? <ObjectiveResult result={result} />
      : <Result result={result} onRetry={retry} retrying={retrying} />)}
    <div className="task-actions">
      {!testSessionId && <Button variant="secondary" icon={<RotateCcw/>} onClick={resetQuestion} disabled={busy || retrying}>Re-do</Button>}
      {!locked && onSaveDraft && <Button variant="secondary" icon={<Save/>} onClick={saveDraft} disabled={!canSubmit || busy}>Save</Button>}
      {!locked && <Button variant="primary" onClick={submit}
        loading={busy} loadingLabel="Evaluating..." disabled={!canSubmit}>Submit</Button>}
    </div>
    {answerText && revealCorrectness && <>
      <Button variant="tertiary" size="sm" className="answer-toggle"
        icon={showAnswer ? <EyeOff/> : <Eye/>} onClick={() => setShowAnswer(value => !value)}>
        {showAnswer ? "Hide Answer" : "Answer"}
      </Button>
      {showAnswer && <div className="answer-reveal"><b>Answer</b><p>{answerText}</p></div>}
    </>}
    {showTranscript && transcriptText && <TranscriptModal title={question.title} text={transcriptText} onClose={() => setShowTranscript(false)} />}
    </section>
    <TaskTips type={question.type} section="listening"
      note={question.evaluationType === "objective" ? OBJECTIVE_SCORING_NOTE : AI_SCORING_NOTE}/>
  </div>;
}

function Empty({ text }) { return <div className="empty">{text}</div>; }

function ListeningFillBlanks({ passage, values, setValues, disabled, maxLength = BLANK_MAX_LENGTH }) {
  const parts = passage.split("____");
  return <p className="listening-fill-passage">
    {parts.map((part, index) => <Fragment key={index}>
      {part}
      {index < parts.length - 1 && <input
        className="listening-fill-input"
        value={values[index] || ""}
        onChange={event => setValues(current => current.map((value, position) => position === index ? event.target.value : value))}
        disabled={disabled}
        maxLength={maxLength}
        aria-label={`Blank ${index + 1}`}
      />}
    </Fragment>)}
  </p>;
}
