import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import App from "../src/App.jsx";
import { api } from "../src/api.js";
import { PRACTICE_TASKS } from "../src/practiceTaskRegistry.js";

vi.mock("../src/api.js", () => ({
  api: {
    auth: { signin: vi.fn(), me: vi.fn(), logout: vi.fn(() => Promise.resolve()) },
    admin: {
      getStats: vi.fn(), getAuditLog: vi.fn(), createUser: vi.fn(), listUsers: vi.fn(), getUser: vi.fn(),
      updateUser: vi.fn(), setStatus: vi.fn(), setSubscription: vi.fn(), renew: vi.fn(), resetPassword: vi.fn(), revokeSessions: vi.fn(),
      questions: { types: vi.fn(), stats: vi.fn(), list: vi.fn(), get: vi.fn(), create: vi.fn(), update: vi.fn(), setStatus: vi.fn(), remove: vi.fn() }
    },
    dashboard: vi.fn(), plan: vi.fn(), questions: vi.fn(), questionIndex: vi.fn(() => Promise.resolve({ questions: [] })), history: vi.fn(), submit: vi.fn(), retryEvaluation: vi.fn(),
    testSessions: { start: vi.fn(), get: vi.fn(), complete: vi.fn(), list: vi.fn() },
    // The PTE Core mock at /mock: five ready mocks, nothing in progress.
    pteCoreMock: {
      plan: vi.fn(() => Promise.resolve({
      sections: ["speaking", "listening", "writing", "reading"],
      plan: [{ section: "reading", type: "mcq-single", label: "Multiple Choice, Single Answer", min: 1, max: 1, perMock: 1, available: 10 }],
      mocks: [1, 2, 3, 4, 5].map(number => ({ number, built: true, ready: true, totalQuestions: 1, shortfalls: [], attempts: 0, lastResult: null })),
      questionsPerMock: 1, shortfalls: [], shortfallOverride: false, ready: true,
      minQuestions: 1, maxQuestions: 1, minDurationMinutes: 2, maxDurationMinutes: 2
    })),
      active: vi.fn(() => Promise.resolve({ testSession: null })),
      start: vi.fn(), complete: vi.fn(), result: vi.fn()
    }
  }
}));

function studentAuthUser() { return { role: "student", name: "Student", username: "pte001" }; }
function renderAt(path, user) {
  localStorage.setItem("pte_token", "test-token");
  localStorage.setItem("pte_user", JSON.stringify(user));
  return render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  api.dashboard.mockResolvedValue({
    stats: { overall: 0, practiceCount: 0, targetScore: 79 }, bySection: [], recent: [],
    streak: { currentStreak: 0, longestStreak: 0, lastLearningDate: null, learnedToday: false }, weeklyActivity: []
  });
});

afterEach(() => { vi.useRealTimers(); });


// "Question 1 / 2" is split across elements so the current number can be set in mono as a
// readout rather than as part of a sentence. Matching on the container keeps these assertions
// about what is displayed, not about how it is marked up.
const positionText = () => document.querySelector(".btn-bar__position")?.textContent.replace(/\s+/g, " ").trim();
async function findPosition(expected) {
  await waitFor(() => expect(positionText()).toBe(expected));
}

// Reading lists each question as "<task name> - <n>". Opening /reading with no ?type= lands on the
// first task in the registry, so the name comes from there.
const ROW_ONE = `${PRACTICE_TASKS.reading[0].label} - 1`;
const ROW_TWO = `${PRACTICE_TASKS.reading[0].label} - 2`;

describe("Practice session — multi-question navigation (Part 6/11/12)", () => {
  const TWO_MCQ = [
    { _id: "q1", section: "reading", type: "mcq-single", title: "Question One", prompt: "Pick one.", options: ["A", "B"] },
    { _id: "q2", section: "reading", type: "mcq-single", title: "Question Two", prompt: "Pick one.", options: ["C", "D"] }
  ];

  it("shows a question list first when more than one question is available; opening one shows a counter and Next/Previous, and Next advances", async () => {
    api.questions.mockResolvedValue({ questions: TWO_MCQ });
    api.history.mockResolvedValue({ submissions: [] });
    renderAt("/reading", studentAuthUser());

    // Question list step first — not dropped straight into question 1.
    await screen.findByText("Done 0, Found 2 questions");
    fireEvent.click(screen.getByText(ROW_ONE).closest(".question-list-row"));

    await findPosition("Question 1 / 2");
    expect(positionText()).toBe("Question 1 / 2");
    expect(screen.getByText("Previous").closest("button")).toBeDisabled();

    fireEvent.click(screen.getByText("Next"));
    await screen.findByText(ROW_TWO);
    expect(positionText()).toBe("Question 2 / 2");
    expect(screen.getByText("Next").closest("button")).toBeDisabled();
  });

  it("Previous returns to the earlier question without submitting anything", async () => {
    api.questions.mockResolvedValue({ questions: TWO_MCQ });
    api.history.mockResolvedValue({ submissions: [] });
    renderAt("/reading", studentAuthUser());

    await screen.findByText("Done 0, Found 2 questions");
    fireEvent.click(screen.getByText(ROW_ONE).closest(".question-list-row"));

    await findPosition("Question 1 / 2");
    fireEvent.click(screen.getByText("Next"));
    await screen.findByText(ROW_TWO);
    fireEvent.click(screen.getByText("Previous"));
    await findPosition("Question 1 / 2");
    expect(api.submit).not.toHaveBeenCalled();
  });

  it("marks a question as Done (with its real score) in the list when the student's history already has a submission for it", async () => {
    api.questions.mockResolvedValue({ questions: TWO_MCQ });
    api.history.mockResolvedValue({ submissions: [{ _id: "sub1", question: { _id: "q1" }, score: 1, maxScore: 1, evaluationStatus: "COMPLETED" }] });
    renderAt("/reading", studentAuthUser());

    await screen.findByText("Done 1, Found 2 questions");
    const row1 = screen.getByText(ROW_ONE).closest(".question-list-row");
    const row2 = screen.getByText(ROW_TWO).closest(".question-list-row");
    expect(row1).toHaveTextContent("Done · 1/1");
    expect(row2).toHaveTextContent("Undone");
  });

  it("Back to list returns from a question to the question-list step", async () => {
    api.questions.mockResolvedValue({ questions: TWO_MCQ });
    api.history.mockResolvedValue({ submissions: [] });
    renderAt("/reading", studentAuthUser());

    await screen.findByText("Done 0, Found 2 questions");
    fireEvent.click(screen.getByText(ROW_ONE).closest(".question-list-row"));
    await findPosition("Question 1 / 2");

    fireEvent.click(screen.getByText("Back to list"));
    await screen.findByText("Done 0, Found 2 questions");
  });

  it("Phase 21: shows a [icon] task-name header banner above the question list", async () => {
    api.questions.mockResolvedValue({ questions: TWO_MCQ });
    api.history.mockResolvedValue({ submissions: [] });
    renderAt("/reading", studentAuthUser());
    await screen.findByText("Done 0, Found 2 questions");
    // Opening /reading with no ?type= lands on whichever task the registry lists first, so the
    // name is read from there — hardcoding it made this fail whenever the menu was reordered,
    // which has nothing to do with whether the banner renders.
    const firstTask = PRACTICE_TASKS.reading[0].label;
    const banner = screen.getByRole("heading", { name: firstTask }).closest(".question-list-banner");
    expect(banner).toBeInTheDocument();
    expect(banner.querySelector(".question-list-banner-icon svg")).toBeInTheDocument();
  });

  it("Phase 21: searching filters the list by title and updates the Found count, without hiding the real per-status counts on the filter tabs", async () => {
    api.questions.mockResolvedValue({ questions: TWO_MCQ });
    api.history.mockResolvedValue({ submissions: [] });
    renderAt("/reading", studentAuthUser());
    await screen.findByText("Done 0, Found 2 questions");

    fireEvent.change(screen.getByPlaceholderText("Search by title or question number..."), { target: { value: "- 2" } });
    await screen.findByText("Done 0, Found 1 question");
    expect(screen.queryByText(ROW_ONE)).not.toBeInTheDocument();
    expect(screen.getByText(ROW_TWO)).toBeInTheDocument();
    // The status-filter tabs still show the true unfiltered counts, unaffected by the search term.
    expect(screen.getByText("All").closest("button")).toHaveTextContent("All2");
  });

  it("Phase 21: searching by question number (position) also matches", async () => {
    api.questions.mockResolvedValue({ questions: TWO_MCQ });
    api.history.mockResolvedValue({ submissions: [] });
    renderAt("/reading", studentAuthUser());
    await screen.findByText("Done 0, Found 2 questions");

    fireEvent.change(screen.getByPlaceholderText("Search by title or question number..."), { target: { value: "2" } });
    await screen.findByText("Done 0, Found 1 question");
    expect(screen.getByText(ROW_TWO)).toBeInTheDocument();
  });

  it("Phase 21: an unmatched search shows a real empty state, not a fabricated result", async () => {
    api.questions.mockResolvedValue({ questions: TWO_MCQ });
    api.history.mockResolvedValue({ submissions: [] });
    renderAt("/reading", studentAuthUser());
    await screen.findByText("Done 0, Found 2 questions");

    fireEvent.change(screen.getByPlaceholderText("Search by title or question number..."), { target: { value: "zzz-no-match" } });
    await screen.findByText("No questions match your search.");
  });

  it("does not show question-navigation chrome when only one question exists", async () => {
    api.questions.mockResolvedValue({ questions: [TWO_MCQ[0]] });
    renderAt("/reading", studentAuthUser());
    await screen.findByText(ROW_ONE);
    expect(screen.queryByText(/Question 1 \//)).not.toBeInTheDocument();
  });
});

describe("Multiple Choice Multiple (mcq-multiple) — Phase 17 new UI", () => {
  const MCQ_MULTI = {
    _id: "qm1", section: "reading", type: "mcq-multiple", title: "Pick two", prompt: "Select all that apply.",
    options: ["Apple", "Banana", "Carrot", "Date"]
  };

  it("allows selecting multiple checkboxes and submits them as an array", async () => {
    api.questions.mockResolvedValue({ questions: [MCQ_MULTI] });
    api.submit.mockResolvedValue({
      submission: {
        _id: "sub1", score: 2, maxScore: 2, evaluationType: "objective", evaluationStatus: "COMPLETED",
        feedback: { correct: true, feedback: ["You selected 2 correct and 0 incorrect option(s)."] }
      }
    });
    renderAt("/reading?type=mcq-multiple", studentAuthUser());

    await screen.findByText("Multiple Choice Multiple - 1");
    fireEvent.click(screen.getByText("Apple"));
    fireEvent.click(screen.getByText("Carrot"));
    fireEvent.click(screen.getByText("Submit Answer"));

    await waitFor(() => expect(api.submit).toHaveBeenCalled());
    const sentAnswer = JSON.parse(api.submit.mock.calls[0][0].get("answer"));
    expect(sentAnswer.sort()).toEqual([0, 2]);
    expect(await screen.findByText("Correct!")).toBeInTheDocument();
  });

  it("keeps Submit disabled until at least one option is selected", async () => {
    api.questions.mockResolvedValue({ questions: [MCQ_MULTI] });
    renderAt("/reading?type=mcq-multiple", studentAuthUser());
    await screen.findByText("Multiple Choice Multiple - 1");
    expect(screen.getByRole("button", { name: "Submit Answer" })).toBeDisabled();
    fireEvent.click(screen.getByText("Apple"));
    expect(screen.getByRole("button", { name: "Submit Answer" })).not.toBeDisabled();
  });

  it("deep-links from the URL's ?type= param directly to mcq-multiple, not the section's default tab", async () => {
    api.questions.mockResolvedValue({ questions: [MCQ_MULTI] });
    renderAt("/reading?type=mcq-multiple", studentAuthUser());
    await screen.findByText("Multiple Choice Multiple - 1");
    expect(screen.getByText("Multiple Choice Multiple").closest("button")).toHaveClass("active");
  });
});

describe("Reopening a completed question starts a fresh attempt", () => {
  // This reverses the original Phase 19 Part 10 behaviour, which restored the stored result when
  // a question was reopened. Practice is now unlimited retries: reopening gives the student a
  // clean attempt, the way a mock test always has, and the list badge carries their BEST score
  // so nothing about their progress is lost by trying again.
  const TWO_MCQ = [
    { _id: "q1", section: "reading", type: "mcq-single", title: "Question One", prompt: "Pick one.", options: ["A", "B"] },
    { _id: "q2", section: "reading", type: "mcq-single", title: "Question Two", prompt: "Pick one.", options: ["C", "D"] }
  ];

  it("offers an unanswered objective question, and never re-submits on open", async () => {
    api.questions.mockResolvedValue({ questions: TWO_MCQ });
    api.history.mockResolvedValue({
      submissions: [{
        _id: "sub1", question: { _id: "q1" }, section: "reading", type: "mcq-single",
        answer: 1, score: 1, maxScore: 1, evaluationType: "objective", evaluationStatus: "COMPLETED",
        feedback: { correct: true, feedback: ["You selected the correct option."], correctAnswerText: null }
      }]
    });
    renderAt("/reading", studentAuthUser());

    // The badge still shows the earlier result, which is where past performance belongs now.
    await screen.findByText("Done 1, Found 2 questions");
    fireEvent.click(screen.getByText(ROW_ONE).closest(".question-list-row"));

    // ...but the question itself opens clean: no stored verdict, nothing preselected, and
    // opening a question must never fire a submission of its own.
    expect(await screen.findByText(ROW_ONE)).toBeInTheDocument();
    expect(screen.queryByText("Correct!")).not.toBeInTheDocument();
    const bOption = screen.getByText("B").closest("label");
    expect(bOption.querySelector("input")).not.toBeChecked();
    expect(bOption.querySelector("input")).not.toBeDisabled();
    expect(api.submit).not.toHaveBeenCalled();
  });

  it("does not resurrect a failed evaluation, and fabricates no score", async () => {
    const REPEAT_SENTENCE = [{ _id: "ra1", section: "speaking", type: "repeat-sentence", title: "Passage One", prompt: "Repeat this sentence." }];
    api.questions.mockResolvedValue({ questions: REPEAT_SENTENCE });
    api.history.mockResolvedValue({
      submissions: [{
        _id: "sub2", question: { _id: "ra1" }, section: "speaking", type: "repeat-sentence",
        transcript: "Some transcript.", score: 0, maxScore: 90, evaluationType: "subjective", evaluationStatus: "FAILED",
        feedback: { overall: "AI feedback is temporarily unavailable. Your objective score (if any) is still valid." }
      }]
    });
    renderAt("/speaking?type=repeat-sentence", studentAuthUser());

    await screen.findByText("Repeat Sentence 1", { selector: "h2" }); // practice shows "<task> <n>", not the stored title
    // The previous failure is not replayed into the new attempt, and no score is invented for it.
    expect(screen.queryByText("AI feedback is temporarily unavailable. Your objective score (if any) is still valid.")).not.toBeInTheDocument();
    expect(screen.queryByText("Retry Evaluation")).not.toBeInTheDocument();
    expect(api.submit).not.toHaveBeenCalled();
  });
});

describe("Speaking task media rendering (Phase 19, Part 2/9)", () => {
  it("renders the question image for Describe Image and the question audio for Repeat Sentence", async () => {
    api.questions
      .mockResolvedValueOnce({ questions: [{ _id: "di1", section: "speaking", type: "describe-image", title: "Chart", prompt: "Describe the image.", imageUrl: "https://example.com/chart.png" }] })
      .mockResolvedValueOnce({ questions: [{ _id: "rs1", section: "speaking", type: "repeat-sentence", title: "Sentence", prompt: "Repeat the sentence.", audioUrl: "https://example.com/clip.mp3" }] });
    api.history.mockResolvedValue({ submissions: [] });

    const { unmount } = renderAt("/speaking?type=describe-image", studentAuthUser());
    await screen.findByText("Chart");
    expect(document.querySelector('img[src="https://example.com/chart.png"]')).toBeInTheDocument();
    unmount();

    renderAt("/speaking?type=repeat-sentence", studentAuthUser());
    await screen.findByText("Repeat Sentence 1", { selector: "h2" }); // practice shows "<task> <n>", not the stored title
    expect(document.querySelector('audio[src="https://example.com/clip.mp3"]')).toBeInTheDocument();
  });
});

describe("Mock timer never displays a negative time", () => {
  it("never shows a negative countdown — it clamps at zero, then immediately switches to a dedicated Time's Up state rather than lingering on 00:00 or going negative", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.pteCoreMock.start.mockResolvedValue({
      testSession: { _id: "ts1", status: "IN_PROGRESS", mockNumber: 1, totalQuestions: 1, expiresAt: new Date(Date.now() + 1000).toISOString() },
      questions: [{ _id: "q1", section: "reading", type: "mcq-single", title: "Q", prompt: "P", options: ["A", "B"] }]
    });
    api.pteCoreMock.complete.mockReturnValue(new Promise(() => {})); // never resolves — isolates the display from the completion race
    renderAt("/mock", studentAuthUser());

    const mockRow = (await screen.findByText("Mock Test 1")).closest("tr");
    fireEvent.click(within(mockRow).getByRole("button", { name: "Start" }));
    await screen.findByText("00:01");
    expect(screen.queryByText(/^-/)).not.toBeInTheDocument();

    await vi.advanceTimersByTimeAsync(5000); // well past expiry
    expect(await screen.findByText("Time's Up")).toBeInTheDocument();
    // At no point was a negative or stale countdown ever shown once expiry was detected.
    expect(screen.queryByText(/^-/)).not.toBeInTheDocument();
  });
});
