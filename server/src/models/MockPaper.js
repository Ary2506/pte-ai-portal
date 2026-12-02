import mongoose from "mongoose";

// One of the fixed PTE Core Mock Test papers (Mock Test 1-5, see pteCoreMockPlan.js).
//
// A paper is built once, from the active question bank, the first time the mocks are opened for an
// attempt, and then kept: every attempt at Mock Test N — first try or re-attempt, by any student —
// gets exactly these questions in exactly this order. The five papers never share a question.
//
// Only an inactive (or deleted) question is ever swapped out of a stored paper, for an unused active
// question of the same task (routes/pteCoreMock.js), so a paper never issues an inactive question.
const mockPaperSchema = new mongoose.Schema({
  number: { type: Number, required: true, min: 1, unique: true },
  // The plan this paper was built under (PTE_CORE_MOCK_PLAN_SIGNATURE). A paper from another plan
  // is replaced once by one built under the current plan.
  planSignature: { type: String, default: null },
  // The paper as built, task by task in exam order: how many questions each task was given.
  taskPlan: [{
    _id: false,
    section: String,
    type: { type: String }, // the task type; spelled out, or Mongoose reads `type` as the field's own type
    label: String,
    min: Number,
    max: Number,
    issued: Number
  }],
  // The questions, in exam order (taskPlan order, then position within the task).
  questionIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "Question" }]
}, { timestamps: true });

export default mongoose.model("MockPaper", mockPaperSchema);
