// The PTE Core Mock Test paper: which tasks it contains, how many questions of each, and in what
// order. The one place this is decided — the start route (routes/pteCoreMock.js) builds every paper
// from it, and the results screen describes tasks from what each session stored at start.
//
// Question-count ranges: the "Questions Range" column of the PTE Core reference table supplied for
// this feature. Only that column is used; the table's per-skill score columns are not counts.
//
// Order:
//   - Sections run Speaking -> Writing -> Reading -> Listening (PTE_CORE_MOCK_SECTION_ORDER below).
//     The tasks below are listed in the order the stored papers were BUILT in, and they must stay
//     that way: PTE_CORE_MOCK_PLAN_SIGNATURE is derived from this list, and changing it would make
//     every stored paper look outdated and be rebuilt with different questions. Each attempt is put
//     into section order when it starts instead (inSectionOrder), with the same questions.
//   - WITHIN a section, tasks follow the portal's existing practice order
//     (client/src/practiceTaskRegistry.js, PRACTICE_TASKS), so the mock reads the same way the
//     practice menus already do. Randomness is only ever inside a task: which questions, never the
//     task order.
//
// `type` is the question-bank type (server/src/questionTypes.js). Reading "Reading & Writing: Fill
// in the Blanks" is the per-blank dropdown task (fib-dropdown); "Reading: Fill in the Blanks" is the
// shared word-bank task (fill-blanks-dragdrop). Listening "Fill in the Blanks" is the typed-blanks
// task (fill-blanks-typed). Dictation is write-dictation.
export const PTE_CORE_MOCK_PLAN = Object.freeze([
  // Speaking
  { section: "speaking", type: "read-aloud", label: "Read Aloud", min: 6, max: 7 },
  { section: "speaking", type: "repeat-sentence", label: "Repeat Sentence", min: 10, max: 12 },
  { section: "speaking", type: "describe-image", label: "Describe Image", min: 3, max: 4 },
  { section: "speaking", type: "answer-short-question", label: "Answer Short Question", min: 5, max: 6 },
  { section: "speaking", type: "respond-to-situation", label: "Respond to a Situation", min: 2, max: 4 },
  // Listening
  { section: "listening", type: "summarize-spoken-text", label: "Summarize Spoken Text", min: 1, max: 2 },
  // Listening "Multiple Choice, Multiple Answers" (1-2) is left out: the live bank has no active
  // questions for it. Its 1-2 questions are taken from Reading's Multiple Choice, Multiple Answers
  // instead (2-4 below rather than 1-2). To bring it back, restore this line and set Reading's
  // range back to 1-2:
  //   { section: "listening", type: "mcq-multiple", label: "Multiple Choice, Multiple Answers", min: 1, max: 2 },
  { section: "listening", type: "fill-blanks-typed", label: "Fill in the Blanks", min: 2, max: 3 },
  { section: "listening", type: "mcq-single", label: "Multiple Choice, Single Answer", min: 1, max: 2 },
  { section: "listening", type: "select-missing-word", label: "Select Missing Word", min: 1, max: 2 },
  { section: "listening", type: "highlight-incorrect-words", label: "Highlight Incorrect Words", min: 2, max: 3 },
  { section: "listening", type: "write-dictation", label: "Write From Dictation", min: 3, max: 4 },
  // Writing
  { section: "writing", type: "swt", label: "Summarize Written Text", min: 1, max: 2 },
  { section: "writing", type: "write-email", label: "Write Email", min: 2, max: 4 },
  // Reading
  // 1-2 from the reference table, plus the 1-2 that Listening's Multiple Choice, Multiple Answers
  // would have had (see the note under Listening).
  { section: "reading", type: "mcq-multiple", label: "Multiple Choice, Multiple Answers", min: 2, max: 4 },
  { section: "reading", type: "reorder", label: "Reorder Paragraphs", min: 2, max: 3 },
  { section: "reading", type: "fill-blanks-dragdrop", label: "Reading: Fill in the Blanks", min: 4, max: 5 },
  { section: "reading", type: "fib-dropdown", label: "Reading & Writing: Fill in the Blanks", min: 5, max: 6 },
  { section: "reading", type: "mcq-single", label: "Multiple Choice, Single Answer", min: 1, max: 2 }
].map(Object.freeze));

export const PTE_CORE_MOCK_SECTION_ORDER = Object.freeze(["speaking", "writing", "reading", "listening"]);

const sectionRank = section => {
  const rank = PTE_CORE_MOCK_SECTION_ORDER.indexOf(section);
  return rank === -1 ? PTE_CORE_MOCK_SECTION_ORDER.length : rank;
};

/**
 * A paper's tasks and questions put into PTE_CORE_MOCK_SECTION_ORDER, for issuing an attempt.
 * Whole task blocks move together, so no question changes task or section, and tasks (and the
 * questions inside them) keep their existing relative order within a section. The same questions
 * are returned, never added or dropped; a taskPlan that does not account for every question is
 * returned unchanged rather than guessed at.
 */
export function inSectionOrder(taskPlan, questionIds) {
  const plan = taskPlan || [];
  const ids = questionIds || [];
  if (plan.reduce((total, task) => total + (task.issued || 0), 0) !== ids.length) {
    return { taskPlan: plan, questionIds: ids };
  }
  let position = 0;
  const blocks = plan.map((task, index) => {
    const block = { task, index, ids: ids.slice(position, position + task.issued) };
    position += task.issued;
    return block;
  });
  blocks.sort((a, b) => sectionRank(a.task.section) - sectionRank(b.task.section) || a.index - b.index);
  return { taskPlan: blocks.map(b => b.task), questionIds: blocks.flatMap(b => b.ids) };
}

// Each task's display name, from the plan above. Stored papers (models/MockPaper.js) and attempts
// keep a copy of the label from when they were built; withCurrentLabels shows the current name
// instead, without changing anything stored. Labels are not part of PTE_CORE_MOCK_PLAN_SIGNATURE,
// so renaming a task never rebuilds a paper.
const PLAN_LABELS = new Map(PTE_CORE_MOCK_PLAN.map(task => [`${task.section}:${task.type}`, task.label]));

/** A taskPlan (from a paper or an attempt) with every task's label taken from the current plan. */
export function withCurrentLabels(taskPlan) {
  return (taskPlan || []).map(task => {
    const plain = typeof task?.toObject === "function" ? task.toObject() : task;
    const label = PLAN_LABELS.get(`${plain?.section}:${plain?.type}`);
    return label ? { ...plain, label } : plain;
  });
}

// How many questions of each task one attempt issues: the MINIMUM of each task's range in the PTE
// question-range reference supplied for this mock. The stored papers keep the upper limit they were
// built with (questionsPerTask); an attempt takes the FIRST n of each task from its paper, in the
// paper's own order. A stored paper only ever issues active questions (paperReadyToIssue in
// routes/pteCoreMock.js swaps out any that were deactivated), so this keeps active-only selection,
// uniqueness within a paper and each paper's original random choice. The plan above (and so
// PTE_CORE_MOCK_PLAN_SIGNATURE) is unchanged, so no paper is rebuilt.
//
// Listening "Multiple Choice, Multiple Answers" (reference minimum 1) is not in the plan — see the
// note in the Listening tasks above — so it cannot be issued from the stored papers.
export const ISSUED_PER_ATTEMPT_LIMITS = Object.freeze({
  "speaking:read-aloud": 6,
  "speaking:repeat-sentence": 10,
  "speaking:describe-image": 3,
  "speaking:answer-short-question": 5,
  "speaking:respond-to-situation": 2,
  "listening:summarize-spoken-text": 1,
  "listening:fill-blanks-typed": 2,
  "listening:mcq-single": 1,
  "listening:select-missing-word": 1,
  "listening:highlight-incorrect-words": 2,
  "listening:write-dictation": 3,
  "writing:swt": 1,
  "writing:write-email": 2,
  "reading:mcq-multiple": 1,
  "reading:reorder": 2,
  "reading:fill-blanks-dragdrop": 4,
  "reading:fib-dropdown": 5,
  "reading:mcq-single": 1
});

const attemptLimitFor = task => ISSUED_PER_ATTEMPT_LIMITS[`${task.section}:${task.type}`];

/** How many questions of `task` one attempt issues. */
export const questionsPerAttempt = task => {
  const limit = attemptLimitFor(task);
  return limit === undefined ? questionsPerTask(task) : Math.min(limit, questionsPerTask(task));
};

/**
 * A paper's tasks and questions as one attempt issues them: each task keeps its questions in order,
 * cut down to its per-attempt limit (ISSUED_PER_ATTEMPT_LIMITS) by keeping the first ones. Nothing
 * is added, reordered or swapped. A taskPlan that does not account for every question is returned
 * unchanged rather than guessed at.
 */
export function withAttemptLimits(taskPlan, questionIds) {
  const plan = (taskPlan || []).map(task => (typeof task?.toObject === "function" ? task.toObject() : task));
  const ids = questionIds || [];
  if (plan.reduce((total, task) => total + (task.issued || 0), 0) !== ids.length) {
    return { taskPlan: plan, questionIds: ids };
  }
  const keptPlan = [];
  const keptIds = [];
  let position = 0;
  for (const task of plan) {
    const block = ids.slice(position, position + task.issued);
    position += task.issued;
    const limit = attemptLimitFor(task);
    const kept = limit === undefined ? block : block.slice(0, limit);
    keptPlan.push(kept.length === task.issued ? task : { ...task, issued: kept.length });
    keptIds.push(...kept);
  }
  return { taskPlan: keptPlan, questionIds: keptIds };
}

/** The plan's tasks in section order (stable within a section), for describing the paper. */
export function planInSectionOrder(plan = PTE_CORE_MOCK_PLAN) {
  return plan
    .map((task, index) => ({ task, index }))
    .sort((a, b) => sectionRank(a.task.section) - sectionRank(b.task.section) || a.index - b.index)
    .map(entry => entry.task);
}

// How many fixed mock papers there are (Mock Test 1 to Mock Test 5). Each is built once from the
// plan above and kept (models/MockPaper.js); no question appears in more than one of them.
export const PTE_CORE_MOCK_COUNT = 5;

// Every paper takes each task's UPPER limit, so all five mocks have exactly the same number of
// questions per task (and in total). `min` is kept above only as the reference range.
export const questionsPerTask = task => task.max;

// Identifies the rule a paper was built under. A stored paper built under a different plan (other
// tasks or other counts) is rebuilt once under the current one, so the five mocks always match.
export const PTE_CORE_MOCK_PLAN_SIGNATURE = PTE_CORE_MOCK_PLAN
  .map(task => `${task.section}:${task.type}:${questionsPerTask(task)}`)
  .join("|");
