import mongoose from "mongoose";

const testSessionSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  // "mock" is the original (now retired) mock; "pte-core" is the PTE Core Mock Test built from
  // pteCoreMockPlan.js (routes/pteCoreMock.js). Existing documents keep "mock" — nothing is migrated.
  testType: { type: String, enum: ["mock", "pte-core"], default: "mock" },
  status: { type: String, enum: ["IN_PROGRESS", "COMPLETED", "ABANDONED", "EXPIRED"], default: "IN_PROGRESS" },
  startedAt: { type: Date, default: Date.now },
  submittedAt: { type: Date, default: null },
  totalQuestions: { type: Number, required: true },
  answeredQuestions: { type: Number, default: 0 },
  // The exact questions issued at start, server-picked — a submission's questionId is only
  // accepted for this session if it appears here (see routes/submissions.js). Not required at
  // the schema level so pre-Phase-7 sessions (created before this field existed) don't fail
  // validation on their next save; those legacy sessions simply skip this specific check.
  questionIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "Question" }],
  // Server-computed at creation only (startedAt + config.mockTestDurationMinutes) — never
  // accepted from the client. Absent on legacy sessions, which never expire (see
  // routes/testSessions.js's expireIfNeeded).
  expiresAt: { type: Date, default: null },
  sectionScores: [{
    _id: false,
    section: String,
    score: Number,
    maxScore: Number
  }],
  totalScore: { type: Number, default: 0 },
  totalMaxScore: { type: Number, default: 0 },
  pendingSubjective: { type: Boolean, default: false },
  // PTE Core Mock only: which fixed paper this attempt is (1-5, models/MockPaper.js). Null on every
  // other session, and on PTE Core attempts made before the fixed papers existed.
  mockNumber: { type: Number, default: null },
  // PTE Core Mock only (empty on every other session). The paper as issued, task by task, in exam
  // order: how many questions each task was given and the range it was drawn from. Lets the results
  // screen report task-wise performance against what was actually issued.
  taskPlan: [{
    _id: false,
    section: String,
    type: { type: String }, // the task type; spelled out, or Mongoose reads `type` as the field's own type
    label: String,
    min: Number,
    max: Number,
    issued: Number
  }],
  // PTE Core Mock only. Tasks whose eligible bank held fewer questions than the range's minimum.
  // Only ever non-empty when the development-only shortfall override was on (see
  // routes/pteCoreMock.js); a normal start refuses instead of building a short paper.
  shortfalls: [{
    _id: false,
    section: String,
    type: { type: String }, // the task type; spelled out, or Mongoose reads `type` as the field's own type
    label: String,
    required: Number,
    available: Number
  }]
}, { timestamps: true });

export default mongoose.model("TestSession", testSessionSchema);
