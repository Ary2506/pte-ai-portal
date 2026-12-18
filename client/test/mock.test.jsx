import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import App from "../src/App.jsx";
import { api } from "../src/api.js";

vi.mock("../src/api.js", () => ({
  api: {
    auth: { signin: vi.fn(), me: vi.fn(), logout: vi.fn(() => Promise.resolve()) },
    admin: {
      getStats: vi.fn(), getAuditLog: vi.fn(), createUser: vi.fn(), listUsers: vi.fn(), getUser: vi.fn(),
      updateUser: vi.fn(), setStatus: vi.fn(), setSubscription: vi.fn(), renew: vi.fn(), resetPassword: vi.fn(), revokeSessions: vi.fn(),
      questions: { types: vi.fn(), stats: vi.fn(), list: vi.fn(), get: vi.fn(), create: vi.fn(), update: vi.fn(), setStatus: vi.fn(), remove: vi.fn() }
    },
    dashboard: vi.fn(), plan: vi.fn(), questions: vi.fn(), questionIndex: vi.fn(() => Promise.resolve({ questions: [] })), history: vi.fn(), submit: vi.fn(), retryEvaluation: vi.fn(),
    testSessions: { start: vi.fn(), get: vi.fn(), complete: vi.fn(), list: vi.fn(), active: vi.fn() },
    pteCoreMock: { plan: vi.fn(), start: vi.fn(), active: vi.fn(), complete: vi.fn(), result: vi.fn() }
  }
}));

function studentAuthUser() { return { role: "student", name: "Student", username: "pte001" }; }
function adminAuthUser() { return { role: "admin", name: "Admin", username: "admin" }; }
function renderAt(path, user) {
  localStorage.setItem("pte_token", "test-token");
  localStorage.setItem("pte_user", JSON.stringify(user));
  return render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
}

// All four issued as "reading" mcq-single questions — a valid stand-in for exercising Mock's
// own timer/navigation/confirmation/expiry logic without re-testing each task component's own
// submit flow (already covered by writing.test.jsx/speaking.test.jsx).
function mockQuestions() {
  return [0, 1, 2, 3].map(i => ({
    _id: `q${i}`, section: "reading", type: "mcq-single", title: `Reading Q${i + 1}`,
    prompt: "Choose the best answer.", options: ["A", "B"], evaluationType: "objective"
  }));
}

const TASK_PLAN = [{ section: "reading", type: "mcq-single", label: "Multiple Choice, Single Answer", min: 1, max: 4, issued: 4 }];

function startedSession(msFromNow = 20 * 60 * 1000) {
  return {
    testSession: { _id: "ts1", status: "IN_PROGRESS", mockNumber: 1, totalQuestions: 4, taskPlan: TASK_PLAN,
      questionIds: ["q0", "q1", "q2", "q3"], expiresAt: new Date(Date.now() + msFromNow).toISOString() },
    questions: mockQuestions()
  };
}

// The PTE Core mock list (GET /api/pte-core-mock/plan): five mocks, each ready to start.
function mockPlan(overrides = {}) {
  return {
    sections: ["speaking", "listening", "writing", "reading"],
    plan: [{ section: "reading", type: "mcq-single", label: "Multiple Choice, Single Answer", min: 1, max: 4, perMock: 4, available: 20 }],
    mocks: [1, 2, 3, 4, 5].map(number => ({ number, built: true, ready: true, totalQuestions: 4, shortfalls: [], attempts: 0, lastResult: null })),
    questionsPerMock: 4, shortfalls: [], shortfallOverride: false, ready: true,
    minQuestions: 4, maxQuestions: 4, minDurationMinutes: 6, maxDurationMinutes: 6,
    ...overrides
  };
}

// Starting a mock: the list's row for Mock Test N, then its Start (or Re-attempt) button.
async function clickStartMock(number = 1) {
  const cell = await screen.findByText(`Mock Test ${number}`);
  fireEvent.click(within(cell.closest("tr")).getByRole("button", { name: /^(Start|Re-attempt)$/ }));
}

function objectiveResult(overrides = {}) {
  return { _id: "sub1", score: 1, maxScore: 1, evaluationType: "objective", feedback: { correct: true, feedback: [] }, ...overrides };
}

// A submitted mock answer shows nothing of its own — no score, no verdict, no banner. What is
// observable is that the question has closed: its Submit button is gone and its inputs are
// disabled. Matches "Submit", "Submit Answer" and "Submit for AI Feedback" but never the test's
// own "Submit Test"/"Finish Test" control.
const submitButton = () => screen.queryByRole("button", { name: /^Submit( Answer| for AI Feedback)?$/ });

async function answerCurrentQuestion() {
  const optionA = (await screen.findAllByText("A"))[0];
  fireEvent.click(optionA);
  fireEvent.click(screen.getByText("Submit Answer"));
  await waitFor(() => expect(submitButton()).not.toBeInTheDocument());
}

beforeEach(() => {
  vi.clearAllMocks();
  // No attempt open unless a test says otherwise, so the mock list is reached as before.
  api.pteCoreMock.active.mockResolvedValue({ testSession: null });
  api.pteCoreMock.plan.mockResolvedValue(mockPlan());
  api.dashboard.mockResolvedValue({ stats: { overall: 0, practiceCount: 0, streak: 0, targetScore: 79 }, bySection: [], recent: [] });
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

describe("Mock test — Save and Submit are different commitments", () => {
  // A mock now separates the two. Save keeps a draft the student can still change; Submit is
  // final and locks the question. Only submitted answers are ever scored, so a draft left
  // unsubmitted counts for nothing — which is what the finish confirmation has to say.
  it("lets a saved answer be changed, and sends nothing to the server", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Reading Q1");

    fireEvent.click((await screen.findAllByText("A"))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    // Saving is client-side only: nothing is scored until the student submits.
    expect(api.submit).not.toHaveBeenCalled();

    // Still editable, and the choice survives a trip to another question and back.
    fireEvent.click(screen.getByText("Next"));
    await screen.findByText("Reading Q2");
    fireEvent.click(screen.getByText("Previous"));
    await screen.findByText("Reading Q1");

    const optionA = (await screen.findAllByText("A"))[0].closest("label");
    expect(optionA.querySelector("input")).toBeChecked();
    expect(optionA.querySelector("input")).not.toBeDisabled();

    // Change it, then submit — the submitted value is the changed one.
    fireEvent.click((await screen.findAllByText("B"))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Submit Answer" }));
    await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(1));
    expect(JSON.parse(api.submit.mock.calls[0][0].get("answer"))).toBe(1);
  });

  it("locks the question on submit and withholds the verdict", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    api.submit.mockResolvedValue({ submission: objectiveResult({ answer: 0 }) });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Reading Q1");

    fireEvent.click((await screen.findAllByText("A"))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Submit Answer" }));
    await waitFor(() => expect(submitButton()).not.toBeInTheDocument());

    // No score, no right/wrong, no correct answer — all of that waits for the results screen.
    expect(screen.queryByText(/Correct!|Not quite\./)).not.toBeInTheDocument();
    // And no way back: neither Save nor Submit remains.
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Submit Answer" })).not.toBeInTheDocument();
    expect((await screen.findAllByText("A"))[0].closest("label").querySelector("input")).toBeDisabled();
  });

  it("Finish Test submits a complete answer that was only saved, once, before completing the attempt", async () => {
    // No separate Submit is required: finishing sends a complete answer instead of dropping it.
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    api.submit.mockResolvedValue({ submission: objectiveResult({ answer: 0 }) });
    api.pteCoreMock.complete.mockResolvedValue({
      testSession: { _id: "ts1", status: "COMPLETED", mockNumber: 1, totalQuestions: 4, taskPlan: TASK_PLAN, sectionScores: [] },
      results: []
    });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Reading Q1");

    fireEvent.click((await screen.findAllByText("A"))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(screen.getByRole("button", { name: "Finish Test" }));
    // A complete answer is not "partly completed", so the dialog does not warn that it scores nothing.
    expect(await screen.findByText("Submit with questions unanswered?")).toBeInTheDocument();
    expect(screen.queryByText(/score nothing — only submitted/i)).not.toBeInTheDocument();
    const confirms = await screen.findAllByRole("button", { name: "Finish Test" });
    fireEvent.click(confirms[confirms.length - 1]);

    await waitFor(() => expect(api.pteCoreMock.complete).toHaveBeenCalledTimes(1));
    expect(api.submit).toHaveBeenCalledTimes(1);
    expect(JSON.parse(api.submit.mock.calls[0][0].get("answer"))).toBe(0);
    expect(api.submit.mock.invocationCallOrder[0]).toBeLessThan(api.pteCoreMock.complete.mock.invocationCallOrder[0]);
  });

  it("Finish Test does not complete the attempt when the answer on screen could not be submitted", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    api.submit.mockRejectedValue(new Error("Network error"));
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Reading Q1");

    fireEvent.click((await screen.findAllByText("A"))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Finish Test" }));
    const confirms = await screen.findAllByRole("button", { name: "Finish Test" });
    fireEvent.click(confirms[confirms.length - 1]);

    await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(1));
    expect((await screen.findAllByText(/the test was not finished/i)).length).toBeGreaterThan(0);
    expect(api.pteCoreMock.complete).not.toHaveBeenCalled();
    // Still on the question, with the answer kept.
    expect((await screen.findAllByText("A"))[0].closest("label").querySelector("input")).toBeChecked();
  });

  it("offers no Save for speaking — a recording is one take", async () => {
    api.pteCoreMock.start.mockResolvedValue({
      testSession: { _id: "ts-speaking", status: "IN_PROGRESS", totalQuestions: 1, expiresAt: new Date(Date.now() + 20 * 60 * 1000).toISOString() },
      questions: [{ _id: "sp1", section: "speaking", type: "respond-to-situation",
        title: "Respond to a Situation", prompt: "Your friends want Italian food.", evaluationType: "subjective" }]
    });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();

    await screen.findByText("Your friends want Italian food.");
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
  });
});

describe("Mock test — drafts survive a refresh", () => {
  it("restores saved answers from storage and clears them when the test finishes", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    const { unmount } = renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Reading Q1");

    fireEvent.click((await screen.findAllByText("A"))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    // Written under a key scoped to this attempt, so a later test never inherits these answers.
    await waitFor(() => expect(localStorage.getItem("pte_core_mock_drafts_ts1")).toBeTruthy());

    // Simulate a refresh: same session comes back, the draft is still there.
    unmount();
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Reading Q1");
    await waitFor(() => {
      const option = screen.getAllByText("A")[0].closest("label");
      expect(option.querySelector("input")).toBeChecked();
    });

    // Finishing submits the restored complete answer on screen, then ends the attempt, so the
    // drafts have nothing left to restore.
    api.submit.mockResolvedValue({ submission: objectiveResult({ answer: 0 }) });
    api.pteCoreMock.complete.mockResolvedValue({
      testSession: { _id: "ts1", status: "COMPLETED", totalScore: 0, totalMaxScore: 4, sectionScores: [] },
      results: []
    });
    fireEvent.click(screen.getByRole("button", { name: "Finish Test" }));
    const confirms = await screen.findAllByRole("button", { name: "Finish Test" });
    fireEvent.click(confirms[confirms.length - 1]);
    await waitFor(() => expect(localStorage.getItem("pte_core_mock_drafts_ts1")).toBeNull());
  });
});

describe("Mock test — the report reports what actually happened", () => {
  function completedWith(results, totals) {
    api.pteCoreMock.complete.mockResolvedValue({
      // As the server sends it: the whole session, including how many questions it issued.
      testSession: { _id: "ts1", status: "COMPLETED", mockNumber: 1, totalQuestions: 4, taskPlan: TASK_PLAN, sectionScores: [], ...totals },
      results
    });
  }

  async function finishTest() {
    fireEvent.click(screen.getByRole("button", { name: "Finish Test" }));
    // The confirmation adds a second "Finish Test"; the dialog's is the last one rendered.
    const confirms = await screen.findAllByRole("button", { name: "Finish Test" });
    fireEvent.click(confirms[confirms.length - 1]);
    await screen.findByText("Overall Practice Score");
  }

  it("counts attempted and not attempted from the rows the server returns", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    completedWith(
      [{ _id: "r1", section: "reading", type: "mcq-single", score: 1, maxScore: 1, evaluationStatus: "COMPLETED" },
       { _id: "r2", section: "reading", type: "mcq-single", score: 0, maxScore: 1, evaluationStatus: "COMPLETED" }],
      { totalScore: 1, totalMaxScore: 2 }
    );
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Reading Q1");
    await finishTest();

    // Four questions in the attempt, two rows came back.
    // Scoped to the summary: the task table below also has an "Attempted" column.
    const summary = within(document.querySelector(".exam-report__summary"));
    const attempted = summary.getByText("Attempted").closest(".metric");
    const notAttempted = summary.getByText("Not attempted").closest(".metric");
    expect(attempted).toHaveTextContent("2");
    expect(attempted).toHaveTextContent("of 4 questions");
    expect(notAttempted).toHaveTextContent("2");
  });

  it("re-reads the result while an answer is still being evaluated, without re-submitting anything", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    completedWith(
      [{ _id: "r1", question: "q0", section: "reading", type: "mcq-single", evaluationStatus: "PROCESSING" }],
      { totalScore: 0, totalMaxScore: 4 }
    );
    api.pteCoreMock.result.mockResolvedValue({
      testSession: { _id: "ts1", status: "COMPLETED", mockNumber: 1, totalQuestions: 4, taskPlan: TASK_PLAN, sectionScores: [] },
      results: [{ _id: "r1", question: "q0", section: "reading", type: "mcq-single", score: 1, maxScore: 1, evaluationStatus: "COMPLETED" }]
    });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Reading Q1");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await finishTest();
    expect(api.pteCoreMock.result).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(20 * 1000 + 100);
    await waitFor(() => expect(api.pteCoreMock.result).toHaveBeenCalledTimes(1));
    // Now final: no further reads, and nothing was submitted or re-evaluated.
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(api.pteCoreMock.result).toHaveBeenCalledTimes(1);
    expect(api.submit).not.toHaveBeenCalled();
    expect(api.retryEvaluation).not.toHaveBeenCalled();
  });

  it("pages the per-question table instead of printing all eighty rows", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    // Twelve answers: enough to need a second page at ten per page.
    completedWith(
      Array.from({ length: 12 }, (_, i) => ({
        _id: `r${i}`, section: "reading", type: "mcq-single", mark: 1,
        evaluationStatus: "COMPLETED", question: { title: `Answer ${i + 1}` }
      })),
      { totalScore: 12, totalMaxScore: 12 }
    );
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Reading Q1");
    await finishTest();

    // Page one holds the first ten, and the eleventh is not rendered at all.
    expect(await screen.findByText("Answer 1")).toBeInTheDocument();
    expect(screen.getByText("Answer 10")).toBeInTheDocument();
    expect(screen.queryByText("Answer 11")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /next/i }));

    expect(await screen.findByText("Answer 11")).toBeInTheDocument();
    expect(screen.getByText("Answer 12")).toBeInTheDocument();
    expect(screen.queryByText("Answer 1")).not.toBeInTheDocument();
  });

  it("shows no pager when every answer fits on one page", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    completedWith(
      [{ _id: "r1", section: "reading", type: "mcq-single", mark: 1, evaluationStatus: "COMPLETED", question: { title: "Only Answer" } }],
      { totalScore: 1, totalMaxScore: 4 }
    );
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Reading Q1");
    await finishTest();

    await screen.findByText("Only Answer");
    expect(screen.queryByRole("button", { name: /next/i })).not.toBeInTheDocument();
  });

  it("reports marks earned out of the questions issued, never a raw total", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    // One mark per question: three earned out of the four the attempt issued.
    completedWith(
      [{ _id: "r1", section: "reading", type: "mcq-single", mark: 1, evaluationStatus: "COMPLETED" },
       { _id: "r2", section: "reading", type: "mcq-single", mark: 1, evaluationStatus: "COMPLETED" },
       { _id: "r3", section: "writing", type: "essay", mark: 0.5, evaluationType: "subjective", evaluationStatus: "COMPLETED" },
       { _id: "r4", section: "reading", type: "mcq-single", mark: 0, evaluationStatus: "COMPLETED" }],
      { totalScore: 2.5, totalMaxScore: 4 }
    );
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Reading Q1");
    await finishTest();

    expect(screen.getByText("2.5")).toBeInTheDocument();
    expect(screen.getByText("/4")).toBeInTheDocument();
    // The raw total was an internal sum of unlike maxima and meant nothing to a student.
    expect(screen.queryByText("Raw score")).not.toBeInTheDocument();
    // Strongest section is gone: a mark count per section says it better.
    expect(screen.queryByText("Strongest")).not.toBeInTheDocument();

    // Scoped to the summary: the per-question table below uses the same words as row labels.
    const summary = within(document.querySelector(".exam-report__summary"));
    expect(summary.getByText("Correct").closest(".metric")).toHaveTextContent("2");
    expect(summary.getByText("Partly correct").closest(".metric")).toHaveTextContent("1");
    expect(summary.getByText("Incorrect").closest(".metric")).toHaveTextContent("1");
  });
});

describe("Mock test — the paper is never marked mid-exam", () => {
  // Reading and listening questions that colour blanks green/red on submit would, in a mock, tell
  // the student their result question by question. The marking still happens — it is just
  // withheld until the results screen. Standalone practice is untouched and marks immediately;
  // test/fibDropdown.test.jsx and the practice suites pin that side.
  const HIGHLIGHT = [{
    _id: "hl1", section: "listening", type: "highlight-incorrect-words",
    title: "Clock", prompt: "Listen and answer.",
    passageSegments: [
      { type: "word", index: 0, text: "time" }, { type: "text", value: " " },
      { type: "word", index: 1, text: "success" }, { type: "text", value: " " },
      { type: "word", index: 2, text: "imagine" }
    ],
    evaluationType: "objective"
  }];

  it("keeps a chosen word neutral after submitting, never green or red", async () => {
    api.pteCoreMock.start.mockResolvedValue({
      testSession: { _id: "ts1", status: "IN_PROGRESS", totalQuestions: 1, expiresAt: new Date(Date.now() + 1200000).toISOString() },
      questions: HIGHLIGHT
    });
    api.submit.mockResolvedValue({
      submission: { _id: "s1", answer: [1], score: 0, maxScore: 1, evaluationType: "objective",
        evaluationStatus: "COMPLETED", feedback: { correct: false, correctIndexes: [0] } }
    });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Clock");

    fireEvent.click(screen.getByRole("button", { name: "success" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(submitButton()).not.toBeInTheDocument());

    // The student's own pick keeps the neutral accent it had before submitting.
    const picked = screen.getByRole("button", { name: "success" });
    expect(picked.className).toContain("picked");
    expect(picked.className).not.toContain("wrong-pick");
    expect(picked.className).not.toContain("correct-caught");

    // And the word they missed is not quietly revealed as the answer.
    expect(screen.getByRole("button", { name: "time" }).className).not.toContain("correct-caught");
    expect(screen.queryByText(/Answer:/)).not.toBeInTheDocument();
  });

  it("offers no Answer reveal during a mock", async () => {
    api.pteCoreMock.start.mockResolvedValue({
      testSession: { _id: "ts1", status: "IN_PROGRESS", totalQuestions: 1, expiresAt: new Date(Date.now() + 1200000).toISOString() },
      questions: HIGHLIGHT
    });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Clock");

    expect(screen.queryByRole("button", { name: /^(Answer|Hide Answer)$/ })).not.toBeInTheDocument();
  });

  it("confirms a submission with a toast, since nothing else changes on screen", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    api.submit.mockResolvedValue({ submission: objectiveResult({ answer: 0 }) });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Reading Q1");

    fireEvent.click((await screen.findAllByText("A"))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Submit Answer" }));

    expect(await screen.findByText("Question submitted.")).toBeInTheDocument();
  });
});

describe("Mock test — a refresh resumes the attempt", () => {
  // A mock runs for two hours. A refresh, a closed tab or a browser that reloads itself used to
  // drop the student on the start screen while their attempt stayed open on the server with the
  // clock running — and starting again was the only visible option.
  const IN_PROGRESS = {
    testSession: { _id: "ts1", status: "IN_PROGRESS", totalQuestions: 4,
      expiresAt: new Date(Date.now() + 20 * 60 * 1000).toISOString() },
    questions: mockQuestions(),
    submissions: [{ _id: "s1", question: { _id: "q0" }, section: "reading", type: "mcq-single",
      answer: 1, score: 1, maxScore: 1, evaluationType: "objective", evaluationStatus: "COMPLETED" }]
  };

  it("reopens the test itself, not the start screen", async () => {
    api.pteCoreMock.active.mockResolvedValue(IN_PROGRESS);
    renderAt("/mock", studentAuthUser());

    // Straight back into the attempt; no invitation to abandon it.
    expect(await screen.findByText("Reading Q1")).toBeInTheDocument();
    expect(screen.queryByText("Choose a mock test")).not.toBeInTheDocument();
    expect(api.pteCoreMock.start).not.toHaveBeenCalled();
  });

  it("brings back answers already submitted, still locked", async () => {
    api.pteCoreMock.active.mockResolvedValue(IN_PROGRESS);
    renderAt("/mock", studentAuthUser());
    await screen.findByText("Reading Q1");

    // Question 1 was submitted before the refresh: its answer is shown and cannot be changed.
    const chosen = (await screen.findAllByText("B"))[0].closest("label");
    await waitFor(() => expect(chosen.querySelector("input")).toBeChecked());
    expect(chosen.querySelector("input")).toBeDisabled();
    expect(submitButton()).not.toBeInTheDocument();
  });

  it("falls back to the mock list when nothing is open", async () => {
    api.pteCoreMock.active.mockResolvedValue({ testSession: null });
    renderAt("/mock", studentAuthUser());
    expect(await screen.findByText("Choose a mock test")).toBeInTheDocument();
    expect(await screen.findAllByRole("button", { name: "Start" })).toHaveLength(5);
  });

  it("still offers a fresh attempt if the lookup fails", async () => {
    // A failed check must never block the student from starting a test.
    api.pteCoreMock.active.mockRejectedValue(new Error("network"));
    renderAt("/mock", studentAuthUser());
    expect(await screen.findByText("Choose a mock test")).toBeInTheDocument();
    expect(await screen.findAllByRole("button", { name: "Start" })).toHaveLength(5);
  });
});

describe("Mock test — revisiting an answered question", () => {
  // A mock allows one attempt per question and the server rejects a second with 409
  // DUPLICATE_SUBMISSION, so navigating back has to show what was actually answered. A blank form
  // would read as though the answer had been lost, and the student cannot re-submit to recover it.
  //
  // This is the opposite of standalone practice, which allows unlimited retries and deliberately
  // reopens a question clean (see test/retryAttempt.test.jsx).
  it("shows the stored answer and score again, and does not re-submit", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    // answer: 0 is the index of option "A", which answerCurrentQuestion() clicks. A real
    // submission carries it; without it there is nothing to seed the restored selection from.
    api.submit.mockResolvedValue({ submission: objectiveResult({ answer: 0 }) });
    renderAt("/mock", studentAuthUser());

    await clickStartMock();
    await answerCurrentQuestion();
    expect(api.submit).toHaveBeenCalledTimes(1);

    // Move on, then come back.
    fireEvent.click(screen.getByText("Next"));
    await screen.findByText("Reading Q2");
    fireEvent.click(screen.getByText("Previous"));
    await screen.findByText("Reading Q1");

    // The result is still there, the chosen option is still shown, and nothing was sent again.
    await waitFor(() => expect(submitButton()).not.toBeInTheDocument());
    const chosen = (await screen.findAllByText("A"))[0].closest("label");
    expect(chosen.querySelector("input")).toBeChecked();
    expect(chosen.querySelector("input")).toBeDisabled();
    expect(api.submit).toHaveBeenCalledTimes(1);
  });

  it("leaves an unanswered question blank when revisited", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    renderAt("/mock", studentAuthUser());

    await clickStartMock();
    fireEvent.click(await screen.findByText("Next"));
    await screen.findByText("Reading Q2");
    fireEvent.click(screen.getByText("Previous"));
    await screen.findByText("Reading Q1");

    // Never answered, so there is nothing to restore — it must still be answerable.
    const option = (await screen.findAllByText("A"))[0].closest("label");
    expect(option.querySelector("input")).not.toBeChecked();
    expect(option.querySelector("input")).not.toBeDisabled();
    expect(submitButton()).toBeInTheDocument();
  });
});

describe("Mock test — countdown timer", () => {
  it("renders a countdown once the mock starts", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    renderAt("/mock", studentAuthUser());

    await clickStartMock();
    expect(await screen.findByText("Time Remaining")).toBeInTheDocument();

    // Not an exact "20:00": this runs on real timers, so if the Mock chunk takes a moment to
    // load the clock has already ticked by the time the assertion runs, and the test failed only
    // under full-suite load. What matters here is that a countdown rendered near its start — the
    // next test is the one that pins the ticking itself.
    expect(await screen.findByText(/^(20:00|19:5\d)$/)).toBeInTheDocument();
  });

  it("counts down as real time (simulated) elapses", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    renderAt("/mock", studentAuthUser());

    await clickStartMock();
    await screen.findByText("20:00");

    await vi.advanceTimersByTimeAsync(61 * 1000);
    expect(await screen.findByText("18:59")).toBeInTheDocument();
  });

  it("stops ticking after the component unmounts — no interval left running", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    const { unmount } = renderAt("/mock", studentAuthUser());

    await clickStartMock();
    await screen.findByText("20:00");
    unmount();

    await vi.advanceTimersByTimeAsync(20 * 60 * 1000 + 5000);
    // If the interval were still running it would have fired the auto-submit complete() call.
    expect(api.pteCoreMock.complete).not.toHaveBeenCalled();
  });
});

describe("Mock test — question overview and navigation", () => {
  it("renders one overview entry per issued question", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    renderAt("/mock", studentAuthUser());
    await clickStartMock();

    await screen.findByText("Question 1 of 4");
    for (let i = 1; i <= 4; i++) expect(screen.getByRole("button", { name: String(i) })).toBeInTheDocument();
  });

  it("marks the current question and updates answered/unanswered state as questions are answered", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    api.submit.mockResolvedValue({ submission: objectiveResult() });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    const q1Button = screen.getByRole("button", { name: "1" });
    expect(q1Button.className).toContain("current");
    expect(q1Button.className).not.toContain("answered");

    await answerCurrentQuestion();
    // Still the current question right after answering it — "current" takes priority over
    // "answered" in the overview's own state while it's the one on screen.
    expect(screen.getByRole("button", { name: "1" }).className).toContain("current");

    // Jumping via the overview only ever indexes into the four questions already on screen.
    fireEvent.click(screen.getByRole("button", { name: "2" }));
    await screen.findByText("Question 2 of 4");
    expect(screen.getByRole("button", { name: "1" }).className).toContain("answered");
    expect(screen.getByRole("button", { name: "2" }).className).toContain("current");
    expect(screen.getByRole("button", { name: "3" }).className).toContain("unanswered");
  });

  it("lets Next advance past an unanswered question, matching the overview strip's own free navigation", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    // Question 1 is never answered here — Next must still be enabled and work.
    expect(screen.getByRole("button", { name: "Next" })).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("Question 2 of 4");
    expect(screen.getByRole("button", { name: "1" }).className).toContain("unanswered");
  });
});

describe("Mock test — finish confirmation", () => {
  it("shows a confirmation dialog instead of completing immediately", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    fireEvent.click(screen.getByText("Finish Test"));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(api.pteCoreMock.complete).not.toHaveBeenCalled();
  });

  it("says how many were attempted, and what leaving the rest behind costs", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    fireEvent.click(screen.getByText("Finish Test"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Submit with questions unanswered?");
    expect(dialog).toHaveTextContent("You have attempted 0 of 4 questions");
    expect(dialog).toHaveTextContent("score nothing");
    expect(dialog).toHaveTextContent("Are you sure you want to submit?");
  });

  it("cancel closes the dialog and never calls complete", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    fireEvent.click(screen.getByText("Finish Test"));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByText("Cancel"));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(api.pteCoreMock.complete).not.toHaveBeenCalled();
  });

  it("only calls complete once the dialog is confirmed", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    api.pteCoreMock.complete.mockResolvedValue({ testSession: { status: "COMPLETED", totalScore: 2, totalMaxScore: 4, sectionScores: [{ section: "reading", score: 2, maxScore: 4 }] } });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    fireEvent.click(screen.getByText("Finish Test"));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getAllByText("Finish Test")[1]); // the confirm-panel's button, not the trigger

    await waitFor(() => expect(api.pteCoreMock.complete).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Overall Practice Score")).toBeInTheDocument();
  });
});

describe("Mock test — expiry", () => {
  // The PTE Core mock scores an attempt whose time ran out from the answers submitted in time; the
  // original mock refused it and showed an "expired" screen with no result at all.
  const timedOutResult = () => ({
    testSession: { _id: "ts1", status: "COMPLETED", mockNumber: 1, totalQuestions: 4, taskPlan: TASK_PLAN,
      totalScore: 0, totalMaxScore: 4, sectionScores: [{ section: "reading", score: 0, maxScore: 4 }] },
    results: [], timedOut: true
  });

  it("auto-submits exactly once when the countdown reaches zero, and shows the report with a time-ran-out note", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.pteCoreMock.start.mockResolvedValue(startedSession(2000));
    api.pteCoreMock.complete.mockResolvedValue(timedOutResult());
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    await vi.advanceTimersByTimeAsync(2500);
    expect(await screen.findByText("Mock Test 1 Complete")).toBeInTheDocument();
    expect(screen.getByText(/Time ran out before the test was submitted/)).toBeInTheDocument();

    await vi.advanceTimersByTimeAsync(10000);
    expect(api.pteCoreMock.complete).toHaveBeenCalledTimes(1); // never retried automatically
  });

  it("never shows a fabricated score when scoring at time-up fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.pteCoreMock.start.mockResolvedValue(startedSession(1000));
    api.pteCoreMock.complete.mockRejectedValue(new Error("Network error"));
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(api.pteCoreMock.complete).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Network error")).toBeInTheDocument();
    expect(screen.queryByText("Overall Practice Score")).not.toBeInTheDocument();
  });

  it("scores an attempt whose time ran out while the student was away, when they come back", async () => {
    api.pteCoreMock.active.mockResolvedValue({ testSession: null, expiredSessionId: "ts1" });
    api.pteCoreMock.complete.mockResolvedValue(timedOutResult());
    renderAt("/mock", studentAuthUser());
    expect(await screen.findByText("Mock Test 1 Complete")).toBeInTheDocument();
    expect(api.pteCoreMock.complete).toHaveBeenCalledWith("ts1");
    expect(screen.getByText(/Time ran out before the test was submitted/)).toBeInTheDocument();
  });
});

describe("Mock test — duplicate completion", () => {
  it("shows a dedicated already-completed state instead of a generic error", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    api.pteCoreMock.complete.mockRejectedValue(Object.assign(new Error("already completed"), { code: "SESSION_ALREADY_COMPLETED" }));
    api.pteCoreMock.result.mockRejectedValue(new Error("unavailable"));
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    fireEvent.click(screen.getByText("Finish Test"));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getAllByText("Finish Test")[1]);

    expect(await screen.findByText("This Test Was Already Completed")).toBeInTheDocument();
  });

  it("shows the report that already exists when the test was finished elsewhere", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    api.pteCoreMock.complete.mockRejectedValue(Object.assign(new Error("already completed"), { code: "SESSION_ALREADY_COMPLETED" }));
    api.pteCoreMock.result.mockResolvedValue({ testSession: { _id: "ts1", status: "COMPLETED", mockNumber: 1, totalQuestions: 4,
      taskPlan: TASK_PLAN, totalScore: 3, totalMaxScore: 4, sectionScores: [{ section: "reading", score: 3, maxScore: 4 }] }, results: [] });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    fireEvent.click(screen.getByText("Finish Test"));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getAllByText("Finish Test")[1]);

    expect(await screen.findByText("Mock Test 1 Complete")).toBeInTheDocument();
    expect(api.pteCoreMock.result).toHaveBeenCalledWith("ts1");
  });
});

describe("Mock test — progress bar", () => {
  it("reflects the current question position and updates on Next, Previous, and overview navigation", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuenow", "1");
    expect(bar).toHaveAttribute("aria-valuemin", "1");
    expect(bar).toHaveAttribute("aria-valuemax", "4");
    expect(bar).toHaveAttribute("aria-valuetext", "Question 1 of 4"); // never relies on color alone

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("Question 2 of 4");
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "2");

    fireEvent.click(screen.getByRole("button", { name: "1" })); // overview navigation
    await screen.findByText("Question 1 of 4");
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "1");
  });
});

describe("Mock test — Finish sits with the clock", () => {
  it("is in the status row beside the timer, and there is only one of it", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    const finishButtons = screen.getAllByRole("button", { name: "Finish Test" });
    expect(finishButtons).toHaveLength(1);
    // Beside the clock, not at the foot of the page — at eighty questions the bottom of the page
    // is a long scroll from wherever the student is reading.
    expect(finishButtons[0].closest(".mock-progress-bar")).toBeTruthy();
    expect(finishButtons[0].closest(".mock-progress-bar__end").querySelector(".mock-timer")).toBeTruthy();
    expect(finishButtons[0].closest(".mock-nav")).toBeNull();
  });

  it("takes the primary tier on the last question, where finishing is the way forward", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    expect(screen.getByRole("button", { name: "Finish Test" }).className).toContain("btn--tertiary");

    for (let i = 0; i < 3; i++) {
      fireEvent.click(screen.getByRole("button", { name: "Next" }));
      await screen.findByText(`Question ${i + 2} of 4`);
    }

    // Next is gone on the last question; Finish is promoted in its place, still beside the clock.
    expect(screen.queryByRole("button", { name: "Next" })).not.toBeInTheDocument();
    const finish = screen.getByRole("button", { name: "Finish Test" });
    expect(finish.className).toContain("btn--primary");
    expect(screen.getAllByRole("button", { name: "Finish Test" })).toHaveLength(1);
  });
});

describe("Mock test — where the question overview lives", () => {
  it("sits in the mock's own right-hand column, beside the question rather than above it", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    const overview = document.querySelector(".mock-qnav");
    expect(overview).toBeTruthy();
    // A sibling of the task, in the mock's own grid — NOT inside the task subtree, which is
    // keyed by question id and so is torn down and rebuilt on every Next.
    expect(overview.closest(".mock-layout")).toBeTruthy();
    expect(overview.closest(".mock-layout__main")).toBeNull();
    expect(overview.closest(".task-layout")).toBeNull();
  });

  it("still numbers every question by its position in the whole test", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    const numbers = [...document.querySelectorAll(".mock-qnav-item")].map(b => b.textContent);
    expect(numbers).toEqual(["1", "2", "3", "4"]);
  });
});

describe("Mock test — the overview survives moving between questions", () => {
  it("keeps the very same DOM node across Next, so it cannot flicker or jump", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    const before = document.querySelector(".mock-qnav");
    const firstButton = before.querySelector(".mock-qnav-item");

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("Question 2 of 4");

    // Identity, not equality: a remounted panel would be a different element, which is what made
    // the list rebuild on every question when it lived inside the keyed task subtree.
    expect(document.querySelector(".mock-qnav")).toBe(before);
    expect(before.querySelector(".mock-qnav-item")).toBe(firstButton);
  });

  it("still moves the current-question highlight", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    const items = () => [...document.querySelectorAll(".mock-qnav-item")];
    expect(items()[0].className).toContain("current");

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("Question 2 of 4");
    expect(items()[0].className).not.toContain("current");
    expect(items()[1].className).toContain("current");
  });
});

describe("Mock test — no coaching during a scored exam", () => {
  it("hides the tips panel, which ordinary practice shows", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    expect(document.querySelector(".panel.tips")).toBeNull();
    // The overview is still there, in the mock's own column.
    expect(document.querySelector(".mock-layout > .mock-qnav")).toBeTruthy();
  });

  it("hides the writing composition panel too — the rail holds the overview and nothing else", async () => {
    api.pteCoreMock.start.mockResolvedValue({
      testSession: { _id: "ts2", status: "IN_PROGRESS", totalQuestions: 1, expiresAt: new Date(Date.now() + 9e5).toISOString() },
      questions: [{ _id: "w1", section: "writing", type: "swt", title: "Summarize Written Text",
        prompt: "Summarize in one sentence.", passage: "A passage.", evaluationType: "subjective" }]
    });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByPlaceholderText("Type your answer here...");

    expect(document.querySelector(".compose-panel")).toBeNull();
    expect(document.querySelector(".panel.tips")).toBeNull();
    expect(document.querySelector(".mock-layout > .mock-qnav")).toBeTruthy();
  });

  it("still enforces and reports the character cap with the panel hidden", async () => {
    api.pteCoreMock.start.mockResolvedValue({
      testSession: { _id: "ts3", status: "IN_PROGRESS", totalQuestions: 1, expiresAt: new Date(Date.now() + 9e5).toISOString() },
      questions: [{ _id: "w2", section: "writing", type: "swt", title: "Summarize Written Text",
        prompt: "Summarize in one sentence.", passage: "A passage.", evaluationType: "subjective" }]
    });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    const textarea = await screen.findByPlaceholderText("Type your answer here...");

    // Hiding the readout must not mean losing the limit. SWT caps at 500 characters, spaces
    // excluded, and the cap is a hard block: input that would exceed it is refused outright
    // rather than silently truncated.
    fireEvent.change(textarea, { target: { value: "a".repeat(500) } });
    expect(textarea.value.length).toBe(500);
    fireEvent.change(textarea, { target: { value: "a".repeat(501) } });
    expect(textarea.value.length).toBe(500); // the 501st character never lands

    // ...and the counter that replaces the panel says so.
    const counter = document.querySelector(".compose-inline");
    expect(counter).toBeTruthy();
    expect(counter.textContent).toContain("500");
    expect(counter.textContent).toContain("limit reached");
  });

  it("leaves the tips panel in place for the same task outside a mock", async () => {
    api.questions.mockResolvedValue({ questions: [{
      _id: "r1", section: "reading", type: "mcq-single", title: "Reading Q1",
      prompt: "Choose the best answer.", options: ["A", "B"], evaluationType: "objective"
    }] });
    renderAt("/reading?type=mcq-single", studentAuthUser());

    await screen.findByText("Choose the best answer.");
    expect(document.querySelector(".panel.tips")).toBeTruthy();
  });
});

describe("Mock test — confirming a completed test", () => {
  it("still asks before submitting when every question has been attempted", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    api.submit.mockResolvedValue({ submission: objectiveResult() });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    for (let i = 0; i < 4; i++) {
      await answerCurrentQuestion();
      if (i < 3) {
        fireEvent.click(screen.getByRole("button", { name: "Next" }));
        await screen.findByText(`Question ${i + 2} of 4`);
      }
    }

    fireEvent.click(screen.getByText("Finish Test"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Submit your test?");
    expect(dialog).toHaveTextContent("You have attempted all 4 questions");
    expect(dialog).toHaveTextContent("Are you sure you want to submit?");
    // Nothing is submitted until the student confirms, finished or not.
    expect(api.pteCoreMock.complete).not.toHaveBeenCalled();
  });
});

// Each task component keeps the student's answer and its result in its own state, so moving to
// the next question has to give React a reason to build a fresh instance.
//
// Writing was the one that leaked: question 25 opened holding question 24's typed answer and its
// AI evaluation. Reading and Listening happened to survive on a useEffect keyed to question._id
// that clears their state, and Speaking was already keyed — but all four are covered here,
// because "it works for a different reason" is not the same as "it is tested".
describe("Mock test — a question never inherits the previous one's answer", () => {
  function sessionOf(questions) {
    return {
      testSession: { _id: "ts-leak", status: "IN_PROGRESS", totalQuestions: questions.length,
        expiresAt: new Date(Date.now() + 20 * 60 * 1000).toISOString() },
      questions
    };
  }

  async function startAt(questions) {
    api.pteCoreMock.start.mockResolvedValue(sessionOf(questions));
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
  }

  it("writing: the next question opens with an empty editor and no evaluation", async () => {
    await startAt([0, 1].map(i => ({
      _id: `w${i}`, section: "writing", type: "swt", title: "Summarize Written Text",
      prompt: `Summarize passage ${i + 1}.`, passage: `Passage ${i + 1}.`, evaluationType: "subjective"
    })));
    api.submit.mockResolvedValue({
      submission: { _id: "sub-w1", score: 60, maxScore: 90, evaluationType: "subjective",
        evaluationStatus: "COMPLETED", scoringMethod: "heuristic",
        feedback: { strengths: [], improvements: [], overall: "Question 1's writing feedback." } }
    });

    const textarea = await screen.findByPlaceholderText("Type your answer here...");
    fireEvent.change(textarea, { target: { value: "My summary of the first passage." } });
    fireEvent.click(screen.getByRole("button", { name: "Submit for AI Feedback" }));
    await waitFor(() => expect(submitButton()).not.toBeInTheDocument());
    // A mock withholds the verdict entirely — the AI's words belong on the results screen.
    expect(screen.queryByText("Question 1's writing feedback.")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("Summarize passage 2.");
    expect(screen.getByPlaceholderText("Type your answer here...").value).toBe("");
    expect(submitButton()).toBeInTheDocument();
    expect(screen.queryByText("Question 1's writing feedback.")).not.toBeInTheDocument();
    expect(screen.queryByText("My summary of the first passage.")).not.toBeInTheDocument();
  });

  it("reading: the next question opens with nothing selected and no result", async () => {
    await startAt([0, 1].map(i => ({
      _id: `r${i}`, section: "reading", type: "mcq-single", title: `Reading Q${i + 1}`,
      prompt: `Choose for passage ${i + 1}.`, options: ["A", "B"], evaluationType: "objective"
    })));
    api.submit.mockResolvedValue({ submission: objectiveResult() });

    await screen.findByText("Choose for passage 1.");
    fireEvent.click((await screen.findAllByText("A"))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Submit Answer" }));
    await waitFor(() => expect(submitButton()).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("Choose for passage 2.");
    expect(submitButton()).toBeInTheDocument();
    for (const radio of document.querySelectorAll('input[type="radio"]')) {
      expect(radio.checked).toBe(false);
    }
  });

  it("listening: the next question opens with nothing selected and no result", async () => {
    await startAt([0, 1].map(i => ({
      _id: `l${i}`, section: "listening", type: "mcq-single", title: `Listening Q${i + 1}`,
      prompt: `Listen and choose ${i + 1}.`, options: ["A", "B"],
      audioUrl: `https://example.com/clip-${i + 1}.mp3`, evaluationType: "objective"
    })));
    api.submit.mockResolvedValue({ submission: objectiveResult() });

    await screen.findByText("Listen and choose 1.");
    fireEvent.click((await screen.findAllByText("A"))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(submitButton()).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("Listen and choose 2.");
    expect(submitButton()).toBeInTheDocument();
    for (const radio of document.querySelectorAll('input[type="radio"]')) {
      expect(radio.checked).toBe(false);
    }
    // The new question's own clip, not the previous one's.
    expect(document.querySelector("audio.audio").getAttribute("src")).toBe("https://example.com/clip-2.mp3");
  });
});

describe("Mock test — Finish button loading state", () => {
  it("shows 'Finishing...' while completion is in flight, and prevents a second completion request", async () => {
    let resolveComplete;
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    api.pteCoreMock.complete.mockReturnValue(new Promise(res => { resolveComplete = res; }));
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    fireEvent.click(screen.getByText("Finish Test"));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getAllByText("Finish Test")[1]);

    // Matched by role: the label lives in a <span> inside the button now, so findByText would
    // hand back the span rather than the control whose disabled state this asserts.
    const finishingButton = await screen.findByRole("button", { name: "Finishing..." });
    expect(finishingButton).toBeDisabled();
    expect(finishingButton).toHaveAttribute("aria-busy", "true");
    fireEvent.click(finishingButton); // clicking a disabled button fires nothing
    expect(api.pteCoreMock.complete).toHaveBeenCalledTimes(1);

    resolveComplete({ testSession: { status: "COMPLETED", totalScore: 1, totalMaxScore: 4, sectionScores: [{ section: "reading", score: 1, maxScore: 4 }] } });
    expect(await screen.findByText("Overall Practice Score")).toBeInTheDocument();
  });

  it("restores the normal Finish Test label if completion fails with a generic error", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    api.pteCoreMock.complete.mockRejectedValue(new Error("Network error"));
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    fireEvent.click(screen.getByText("Finish Test"));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getAllByText("Finish Test")[1]);

    await waitFor(() => expect(api.pteCoreMock.complete).toHaveBeenCalledTimes(1));
    const restoredButton = await screen.findByText("Finish Test");
    expect(restoredButton).not.toBeDisabled();
    // The failure is a toast now: the test is still on screen and still finishable, so the
    // message belongs beside the page rather than pushing the question layout around.
    expect(screen.getByText("Network error").closest(".toast")).toHaveClass("toast-error");
  });
});

describe("Mock test — accessible state announcements", () => {
  it("announces finishing and completion politely, without interrupting", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    api.pteCoreMock.complete.mockResolvedValue({ testSession: { status: "COMPLETED", totalScore: 1, totalMaxScore: 4, sectionScores: [{ section: "reading", score: 1, maxScore: 4 }] } });
    const { container } = renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    fireEvent.click(screen.getByText("Finish Test"));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getAllByText("Finish Test")[1]);

    await screen.findByText("Overall Practice Score");
    const politeRegion = container.querySelector('[aria-live="polite"]');
    expect(politeRegion.textContent).toBe("Your mock test has been completed and scored.");
  });

  it("announces time-up assertively", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.pteCoreMock.start.mockResolvedValue(startedSession(1000));
    let resolveComplete;
    api.pteCoreMock.complete.mockReturnValue(new Promise(res => { resolveComplete = res; }));
    const { container } = renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    await vi.advanceTimersByTimeAsync(1500);
    await screen.findByText("Time's Up");
    const assertiveRegion = container.querySelector('[aria-live="assertive"]');
    expect(assertiveRegion.textContent).toBe("Time is up. Submitting your test now.");
    resolveComplete({ testSession: { _id: "ts1", status: "COMPLETED", totalScore: 0, totalMaxScore: 4, sectionScores: [] }, results: [], timedOut: true });
  });

  it("does not spam an announcement on every timer tick — only once when crossing the low-time threshold", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.pteCoreMock.start.mockResolvedValue(startedSession(5 * 60 * 1000)); // 5 minutes, so it crosses the 2-minute mark mid-test
    const { container } = renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");

    await vi.advanceTimersByTimeAsync(100 * 1000); // 200s remaining — still above the 2-minute threshold
    const politeRegion = container.querySelector('[aria-live="polite"]');
    expect(politeRegion.textContent).toBe("");

    await vi.advanceTimersByTimeAsync(90 * 1000); // 110s remaining — now under the 2-minute threshold
    expect(politeRegion.textContent).toBe("Less than 2 minutes remaining.");
  });
});

describe("Mock test — admin is unaffected by the student subscription-logout timer", () => {
  it("an admin starting a mock gets its own test-session timer, with no forced logout from the subscription timer", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.admin.getStats.mockResolvedValue({ totalUsers: 0, accountStatus: { active: 0, blocked: 0, suspended: 0 }, paymentStatus: { pending: 0, paid: 0, failed: 0, refunded: 0 }, subscription: { active: 0, expired: 0, notActivated: 0, expiringWithin7Days: 0 } });
    api.admin.getAuditLog.mockResolvedValue({ logs: [] });
    api.admin.questions.stats.mockResolvedValue({ total: 0, active: 0, inactive: 0, bySection: {}, byEvaluationType: {}, byDifficulty: {} });
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    renderAt("/mock", adminAuthUser());

    await clickStartMock();
    expect(await screen.findByText("20:00")).toBeInTheDocument();

    await vi.advanceTimersByTimeAsync(60 * 1000);
    // Still on the mock, still logged in — the (admin-exempt) subscription-expiry logout timer
    // from useAuth never fires for an admin, and it is a separate mechanism from this timer.
    expect(localStorage.getItem("pte_token")).toBe("test-token");
    expect(screen.getByText("Time Remaining")).toBeInTheDocument();
  });
});

// Regression test for a real bug: <SpeakingTaskModule> was rendered in Mock.jsx with no `key`
// prop, so when two speaking questions appeared back to back in one mock test, React reused the
// same component instance across both — its internal `result` state (the just-submitted AI
// feedback for question 1) survived into question 2's render even though question 2's own
// prompt/audio correctly updated, i.e. exactly "question N shown, but the answer/result on screen
// belongs to question N-1". Fixed by keying the element on `q._id` (matching how PracticeTask
// already keys the same component outside Mock), which forces a full remount — and therefore a
// full state reset — on every question change. This test fails on the un-keyed render and passes
// once it's keyed.
describe("Mock test — speaking question identity (result must not leak between questions)", () => {
  function speakingMockQuestions() {
    return [
      { _id: "rts-1", section: "speaking", type: "respond-to-situation", title: "RTS #51 — Italian Food",
        prompt: "Situation one: your friends want Italian food.", answer: "Model answer for situation one.",
        audioUrl: "/audio/respond-to-situation/respond-to-situation-01.wav", evaluationType: "subjective" },
      { _id: "rts-2", section: "speaking", type: "respond-to-situation", title: "RTS #52 — Dinner with Colleague",
        prompt: "Situation two: you feel too ill for dinner plans.", answer: "Model answer for situation two.",
        audioUrl: "/audio/respond-to-situation/respond-to-situation-02.wav", evaluationType: "subjective" }
    ];
  }

  beforeEach(() => {
    global.navigator.mediaDevices = {
      getUserMedia: vi.fn(() => Promise.resolve({ getTracks: () => [{ stop: vi.fn() }] }))
    };
    global.MediaRecorder = class {
      constructor(stream) { this.stream = stream; }
      start() { this.ondataavailable?.({ data: new Blob(["fake-audio-bytes"], { type: "audio/webm" }) }); }
      stop() { this.onstop?.(); }
    };
  });

  it("clears question 1's AI result when navigating to question 2, and shows question 2's own prompt/audio", async () => {
    api.pteCoreMock.start.mockResolvedValue({
      testSession: { _id: "ts-speaking", status: "IN_PROGRESS", totalQuestions: 2, expiresAt: new Date(Date.now() + 20 * 60 * 1000).toISOString() },
      questions: speakingMockQuestions()
    });
    api.submit.mockResolvedValue({
      submission: { _id: "sub-rts-1", score: 72, maxScore: 90, evaluationType: "subjective", evaluationStatus: "COMPLETED",
        scoringMethod: "heuristic", feedback: { strengths: ["Clear response"], improvements: [], overall: "Question 1's feedback.", note: "n", scoringMethod: "heuristic" } }
    });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();

    // Answer question 1.
    expect(await screen.findByText("Situation one: your friends want Italian food.")).toBeInTheDocument();
    fireEvent.click(await screen.findByText("Start Recording"));
    // One take in a mock: no Stop — Submit ends the recording and sends it.
    await waitFor(() => expect(screen.getByRole("button", { name: "Submit for AI Feedback" })).not.toBeDisabled());
    expect(screen.queryByText("Stop Recording")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Submit for AI Feedback"));
    await waitFor(() => expect(submitButton()).not.toBeInTheDocument());
    expect(screen.queryByText("Question 1's feedback.")).not.toBeInTheDocument();

    // Move to question 2 — its own prompt/audio must show, and question 1's result must be gone.
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Situation two: you feel too ill for dinner plans.")).toBeInTheDocument();
    expect(submitButton()).toBeInTheDocument();
    expect(screen.queryByText("Question 1's feedback.")).not.toBeInTheDocument();
    expect(screen.getByText("Record your answer")).toBeInTheDocument();
    expect(screen.getByText("Start Recording")).toBeInTheDocument();
    const audioEl = document.querySelector("audio.audio");
    expect(audioEl.getAttribute("src")).toBe("/audio/respond-to-situation/respond-to-situation-02.wav");
  });
});

describe("PTE Core mock list", () => {
  it("lists the five mocks with their size, each with its own Start", async () => {
    renderAt("/mock", studentAuthUser());
    expect(await screen.findByText("Choose a mock test")).toBeInTheDocument();
    for (let n = 1; n <= 5; n++) expect(screen.getByText(`Mock Test ${n}`)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Start" })).toHaveLength(5);
  });

  it("starts the mock that was chosen", async () => {
    api.pteCoreMock.start.mockResolvedValue({ ...startedSession(), testSession: { ...startedSession().testSession, mockNumber: 3 } });
    renderAt("/mock", studentAuthUser());
    await clickStartMock(3);
    expect(await screen.findByText("Question 1 of 4")).toBeInTheDocument();
    expect(api.pteCoreMock.start).toHaveBeenCalledWith(3);
    expect(screen.getByRole("heading", { name: "Mock Test 3" })).toBeInTheDocument();
  });

  it("offers a re-attempt for a mock already taken, with its attempts and last score", async () => {
    const plan = mockPlan();
    plan.mocks[0] = { ...plan.mocks[0], attempts: 2, lastResult: { totalScore: 3, totalMaxScore: 4, submittedAt: new Date().toISOString() } };
    api.pteCoreMock.plan.mockResolvedValue(plan);
    renderAt("/mock", studentAuthUser());
    const row = (await screen.findByText("Mock Test 1")).closest("tr");
    expect(within(row).getByRole("button", { name: "Re-attempt" })).toBeInTheDocument();
    expect(row).toHaveTextContent("Attempted");
    expect(row).toHaveTextContent("3/4");
  });

  it("shows a mock without enough questions as such, and it cannot be started", async () => {
    const plan = mockPlan();
    plan.mocks[1] = { ...plan.mocks[1], built: false, ready: false,
      shortfalls: [{ section: "reading", type: "mcq-single", label: "Multiple Choice, Single Answer", required: 4, available: 2, needed: 2 }] };
    api.pteCoreMock.plan.mockResolvedValue(plan);
    renderAt("/mock", studentAuthUser());
    const row = (await screen.findByText("Mock Test 2")).closest("tr");
    expect(row).toHaveTextContent("Not enough questions");
    expect(within(row).getByRole("button", { name: "Start" })).toBeDisabled();
  });

  it("a student without all four sections cannot start any mock, and is told why", async () => {
    const partial = { ...studentAuthUser(), sections: [{ section: "speaking", status: "ACTIVE", endDate: new Date(Date.now() + 9e8).toISOString() }] };
    renderAt("/mock", partial);
    await screen.findByText("Mock Test 1");
    for (const button of screen.getAllByRole("button", { name: "Start" })) expect(button).toBeDisabled();
    expect(screen.getByText(/Mock tests need all four sections active/)).toBeInTheDocument();
  });

  it("explains a refused start and refreshes the list", async () => {
    api.pteCoreMock.start.mockRejectedValue(Object.assign(new Error("Mock Test 1 cannot start: the question bank does not hold enough active questions."), { code: "MOCK_BANK_INSUFFICIENT" }));
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    expect(await screen.findByText(/Mock Test 1 cannot start/)).toBeInTheDocument();
    await waitFor(() => expect(api.pteCoreMock.plan).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("Question 1 of 4")).not.toBeInTheDocument();
  });
});

describe("PTE Core mock report", () => {
  it("is titled by its mock and breaks the marks down by task", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    api.pteCoreMock.complete.mockResolvedValue({
      testSession: { _id: "ts1", status: "COMPLETED", mockNumber: 1, totalQuestions: 4, taskPlan: TASK_PLAN,
        totalScore: 1, totalMaxScore: 4, sectionScores: [{ section: "reading", score: 1, maxScore: 4 }] },
      results: [{ _id: "r1", section: "reading", type: "mcq-single", mark: 1, evaluationStatus: "COMPLETED", question: { _id: "q0", title: "Reading Q1", type: "mcq-single" } }]
    });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");
    fireEvent.click(screen.getByText("Finish Test"));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getAllByText("Finish Test")[1]);

    expect(await screen.findByText("Mock Test 1 Complete")).toBeInTheDocument();
    const taskTable = screen.getByText("Performance by task").closest("section");
    const row = within(taskTable).getByText("Multiple Choice, Single Answer").closest("tr");
    expect(row).toHaveTextContent("4"); // issued
    // One of four right: 1 ÷ 4 × 90 = 22.5 on the task's /90 score.
    expect(within(row).getByText("22.5")).toBeInTheDocument();
  });

  it("offers Review Your Answers for the completed attempt, and only once it is completed", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    api.pteCoreMock.complete.mockResolvedValue({
      testSession: { _id: "ts1", status: "COMPLETED", mockNumber: 1, totalQuestions: 4, taskPlan: TASK_PLAN, sectionScores: [] },
      results: []
    });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");
    // While the test runs there is no way into the review.
    expect(screen.queryByRole("link", { name: /Review Your Answers/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Finish Test"));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getAllByText("Finish Test")[1]);
    await screen.findByText("Mock Test 1 Complete");
    expect(screen.getByRole("link", { name: /Review Your Answers/i })).toHaveAttribute("href", "/mock/review/ts1");
  });

  it("shows only scores out of 90 — no raw marks and no second scale", async () => {
    api.pteCoreMock.start.mockResolvedValue(startedSession());
    api.pteCoreMock.complete.mockResolvedValue({
      testSession: { _id: "ts1", status: "COMPLETED", mockNumber: 1, totalQuestions: 4, taskPlan: TASK_PLAN, sectionScores: [] },
      results: [
        { _id: "r1", section: "reading", type: "mcq-single", score: 3, maxScore: 5, evaluationStatus: "COMPLETED", question: { _id: "q0", title: "Blanks answer", type: "mcq-single" } },
        { _id: "r2", section: "reading", type: "mcq-single", score: 1, maxScore: 1, evaluationStatus: "COMPLETED", question: { _id: "q1", title: "Choice answer", type: "mcq-single" } }
      ]
    });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();
    await screen.findByText("Question 1 of 4");
    fireEvent.click(screen.getByText("Finish Test"));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getAllByText("Finish Test")[1]);
    await screen.findByText("Mock Test 1 Complete");

    // Reading: (0.6 + 1 + 0 + 0) ÷ 4 × 90 = 36, shown on the Reading card out of 90.
    const reading = document.querySelector('.mock-skill-card[data-section="reading"]');
    expect(within(reading).getByText("36")).toBeInTheDocument();
    expect(within(reading).getByText("/ 90")).toBeInTheDocument();
    expect(reading).toHaveTextContent("2/4"); // answered of issued — a count, not a score
    // The task table scores the task on the same scale.
    const taskRow = within(screen.getByText("Performance by task").closest("section"))
      .getByText("Multiple Choice, Single Answer").closest("tr");
    expect(within(taskRow).getByText("36")).toBeInTheDocument();

    // No second scoring system anywhere on the page.
    expect(screen.queryByText("Total marks")).not.toBeInTheDocument();
    expect(screen.queryByText("Marks")).not.toBeInTheDocument();
    const page = document.body.textContent;
    expect(page).not.toMatch(/22\.5/);
    expect(page).not.toMatch(/\b3\/5\b/); // the raw fill-in-the-blanks marks
    expect(page).not.toMatch(/\b4\/6\b/); // a raw marks total
    expect(page).not.toMatch(/10[–-]90/);
    // The per-question table keeps its verdicts but no raw Mark column.
    expect(screen.getByText("Blanks answer").closest("tr")).toHaveTextContent("Partly correct");
  });
});

// Speaking in a mock is one take, as in the real exam: once recording starts there is no Stop, no
// re-record and no replay — only Submit — and the answer time running out submits it. Practice is
// unaffected.
describe("Mock test — one take for speaking", () => {
  beforeEach(() => {
    global.navigator.mediaDevices = {
      getUserMedia: vi.fn(() => Promise.resolve({ getTracks: () => [{ stop: vi.fn() }] }))
    };
    global.MediaRecorder = class {
      constructor(stream) { this.stream = stream; }
      start() { this.ondataavailable?.({ data: new Blob(["fake-audio-bytes"], { type: "audio/webm" }) }); }
      stop() { this.onstop?.(); }
    };
  });

  const SPEAKING = {
    "read-aloud": { title: "Exercise and Heart Health", prompt: "Read the passage aloud.", passage: "Regular exercise may help." },
    "describe-image": { title: "Bar chart", prompt: "Describe the image.", imageUrl: "/question-images/describe-image/x.png" },
    "answer-short-question": { title: "ASQ", prompt: "Answer the question.", audioUrl: "/audio/answer-short-question/x.wav" },
    "respond-to-situation": { title: "RTS", prompt: "Your friends want Italian food.", audioUrl: "/audio/respond-to-situation/x.wav" }
  };
  function speakingSession(type) {
    return {
      testSession: { _id: `ts-${type}`, status: "IN_PROGRESS", mockNumber: 1, totalQuestions: 1, expiresAt: new Date(Date.now() + 20 * 60 * 1000).toISOString() },
      questions: [{ _id: `sp-${type}`, section: "speaking", type, evaluationType: "subjective", ...SPEAKING[type] }]
    };
  }

  it.each(Object.keys(SPEAKING))("%s: once recording starts, Submit is the only control", async (type) => {
    api.pteCoreMock.start.mockResolvedValue(speakingSession(type));
    api.submit.mockResolvedValue({ submission: { _id: "s1", score: 50, maxScore: 90, evaluationType: "subjective", evaluationStatus: "COMPLETED" } });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();

    fireEvent.click(await screen.findByRole("button", { name: "Start Recording" }));
    const submit = screen.getByRole("button", { name: "Submit for AI Feedback" });
    await waitFor(() => expect(submit).not.toBeDisabled());
    expect(screen.queryByRole("button", { name: "Stop Recording" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start Recording" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Replay Recording" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Re-do" })).not.toBeInTheDocument();

    fireEvent.click(submit);
    await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(1));
    expect(api.submit.mock.calls[0][0].get("testSessionId")).toBe(`ts-${type}`);
  });

  it("submits the take by itself when the answer time runs out", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.pteCoreMock.start.mockResolvedValue(speakingSession("answer-short-question")); // a 10-second answer
    api.submit.mockResolvedValue({ submission: { _id: "s1", score: 50, maxScore: 90, evaluationType: "subjective", evaluationStatus: "COMPLETED" } });
    renderAt("/mock", studentAuthUser());
    await clickStartMock();

    fireEvent.click(await screen.findByRole("button", { name: "Start Recording" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Submit for AI Feedback" })).not.toBeDisabled());
    await vi.advanceTimersByTimeAsync(11 * 1000);
    await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(1));
  });

  it("practice is unchanged: the same task still offers Stop Recording", async () => {
    api.questions.mockResolvedValue({ questions: [{ _id: "di-practice", section: "speaking", type: "describe-image", evaluationType: "subjective", ...SPEAKING["describe-image"] }] });
    api.history.mockResolvedValue({ submissions: [] });
    renderAt("/speaking?type=describe-image", studentAuthUser());
    const entry = await screen.findByText("Describe Image 1").catch(() => null);
    if (entry) fireEvent.click(entry);
    fireEvent.click(await screen.findByRole("button", { name: "Start Recording" }));
    expect(await screen.findByRole("button", { name: "Stop Recording" })).toBeInTheDocument();
  });
});
