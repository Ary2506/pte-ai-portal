// The PTE Core Mock Test paper: which tasks it contains, how many questions of each, and in what
// order. The one place this is decided — the start route (routes/pteCoreMock.js) builds every paper
// from it, and the results screen describes tasks from what each session stored at start.
//
// Question-count ranges: the "Questions Range" column of the PTE Core reference table supplied for
// this feature. Only that column is used; the table's per-skill score columns are not counts.
//
// Order:
//   - Sections run Speaking -> Listening -> Writing -> Reading, as specified for this mock.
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
  { section: "speaking", type: "answer-short-question", label: "Answer Short Questions", min: 5, max: 6 },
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
  { section: "listening", type: "write-dictation", label: "Dictation", min: 3, max: 4 },
  // Writing
  { section: "writing", type: "swt", label: "Summarize Written Text", min: 1, max: 2 },
  { section: "writing", type: "write-email", label: "Email Writing", min: 2, max: 4 },
  // Reading
  // 1-2 from the reference table, plus the 1-2 that Listening's Multiple Choice, Multiple Answers
  // would have had (see the note under Listening).
  { section: "reading", type: "mcq-multiple", label: "Multiple Choice, Multiple Answers", min: 2, max: 4 },
  { section: "reading", type: "reorder", label: "Reorder Paragraphs", min: 2, max: 3 },
  { section: "reading", type: "fill-blanks-dragdrop", label: "Reading: Fill in the Blanks", min: 4, max: 5 },
  { section: "reading", type: "fib-dropdown", label: "Reading & Writing: Fill in the Blanks", min: 5, max: 6 },
  { section: "reading", type: "mcq-single", label: "Multiple Choice, Single Answer", min: 1, max: 2 }
].map(Object.freeze));

export const PTE_CORE_MOCK_SECTION_ORDER = Object.freeze(["speaking", "listening", "writing", "reading"]);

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
