// PTE Core Mock Test — Answer Review page (pages/MockReview.jsx). The API is mocked: no server,
// no database. The review payload mirrors GET /api/pte-core-mock/:id/review.
import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, within, waitFor } from "@testing-library/react";
import { MemoryRouter, Routes, Route, useLocation } from "react-router-dom";
import MockReview from "../src/pages/MockReview.jsx";
import { api } from "../src/api.js";

vi.mock("../src/api.js", () => ({
  api: { pteCoreMock: { review: vi.fn() }, ownRecordingSrc: vi.fn() }
}));

const choice = (n, answer, picked, extra = {}) => ({
  number: n, questionId: `q${n}`,
  question: { _id: `q${n}`, section: "reading", type: "mcq-single", title: `Reading Q${n}`, prompt: "Choose the best answer.",
    options: ["Alpha", "Bravo", "Charlie"], answer, evaluationType: "objective", explanation: `Why for Q${n}.` },
  answerKey: { correctAnswerText: ["Alpha", "Bravo", "Charlie"][answer], correctIndexes: null, corrections: null },
  reference: null,
  submission: picked === null ? null : {
    _id: `s${n}`, section: "reading", type: "mcq-single", answer: picked, evaluationType: "objective", evaluationStatus: "COMPLETED",
    score: picked === answer ? 1 : 0, maxScore: 1, mark: picked === answer ? 1 : 0,
    feedback: { correct: picked === answer, feedback: [picked === answer ? "Correct." : "Not quite the right answer.", `Why for Q${n}.`] }
  },
  ...extra
});

const describeImage = {
  number: 4, questionId: "q4",
  question: { _id: "q4", section: "speaking", type: "describe-image", title: "Bar chart", prompt: "Describe the image.", imageUrl: "/img.png", evaluationType: "subjective" },
  answerKey: null,
  reference: { text: null, sample: "The chart compares four regions.", recording: null },
  submission: {
    _id: "s4", section: "speaking", type: "describe-image", transcript: "the graph shows many things", evaluationType: "subjective", evaluationStatus: "COMPLETED",
    score: 30, maxScore: 90, mark: 0, scoringMethod: "ai", hasAudio: false,
    feedback: { scoringMethod: "ai", strengths: ["Clear voice"], improvements: ["Mention the key trend"], overall: "Describe the main comparison.", criteria: { content: 40, fluency: 55 } }
  }
};

function payload() {
  return {
    testSession: { _id: "ts1", status: "COMPLETED", mockNumber: 2, submittedAt: "2026-12-01T10:00:00Z",
      taskPlan: [{ section: "reading", type: "mcq-single", label: "Multiple Choice, Single Answer", issued: 3 }, { section: "speaking", type: "describe-image", label: "Describe Image", issued: 1 }] },
    items: [choice(1, 2, 2), choice(2, 0, 1), choice(3, 1, null), describeImage]
  };
}

let lastLocation = null;
function LocationSpy() { lastLocation = useLocation(); return null; }

function renderReview(path = "/mock/review/ts1") {
  return render(<MemoryRouter initialEntries={[path]}>
    <Routes><Route path="/mock/review/:attemptId" element={<><MockReview/><LocationSpy/></>}/></Routes>
  </MemoryRouter>);
}

const card = () => document.querySelector(".review-card");
// An option's row in the options list (its text also appears in the "Correct answer" summary).
const optionRow = text => [...card().querySelectorAll(".review-option")].find(li => li.querySelector(".review-option__text")?.textContent === text);

beforeEach(() => {
  vi.clearAllMocks();
  lastLocation = null;
  api.pteCoreMock.review.mockResolvedValue(payload());
});

describe("Mock answer review", () => {
  it("loads the review of exactly the attempt in the URL", async () => {
    renderReview("/mock/review/ts1");
    expect(await screen.findByText("Answer Review — Mock Test 2")).toBeInTheDocument();
    expect(api.pteCoreMock.review).toHaveBeenCalledWith("ts1");
  });

  it("1. a correct objective answer is shown as correct, on the right option", async () => {
    renderReview();
    await screen.findByText("Reading Q1");
    expect(within(card()).getByText("Correct")).toBeInTheDocument();
    const charlie = optionRow("Charlie");
    expect(charlie).toHaveClass("is-correct");
    expect(charlie).toHaveTextContent("Your answer");
    expect(charlie).toHaveTextContent("Correct answer");
  });

  it("2. an incorrect objective answer shows the student's pick and the correct answer", async () => {
    renderReview("/mock/review/ts1?q=2");
    await screen.findByText("Reading Q2");
    expect(within(card()).getByText("Incorrect")).toBeInTheDocument();
    const bravo = optionRow("Bravo");
    expect(bravo).toHaveClass("is-incorrect");
    expect(bravo).toHaveTextContent("Your answer");
    const alpha = optionRow("Alpha");
    expect(alpha).toHaveClass("is-missed");
    expect(alpha).toHaveTextContent("Correct answer");
    expect(within(card()).getByText("Why for Q2.")).toBeInTheDocument(); // the explanation
  });

  it("3. an unanswered question is marked Not answered and still shows the correct answer", async () => {
    renderReview("/mock/review/ts1?q=3");
    await screen.findByText("Reading Q3");
    expect(within(card()).getAllByText("Not answered").length).toBeGreaterThan(0);
    expect(within(card()).getByText(/did not submit an answer/i)).toBeInTheDocument();
    expect(optionRow("Bravo")).toHaveClass("is-missed");
    expect(within(card()).queryByText("Your answer")).not.toBeInTheDocument();
  });

  it("4. a subjective answer shows the response, the sample answer and its evaluation — without claiming the sample is the only answer", async () => {
    renderReview("/mock/review/ts1?q=4");
    await screen.findByText("Bar chart");
    expect(within(card()).getByText("the graph shows many things")).toBeInTheDocument();
    expect(within(card()).getByText("The chart compares four regions.")).toBeInTheDocument();
    expect(within(card()).getByText(/one possible response/i)).toBeInTheDocument();
    expect(within(card()).getByText(/not from matching a sample answer/i)).toBeInTheDocument();
    expect(within(card()).getByText("Mention the key trend")).toBeInTheDocument();
    expect(within(card()).getByText(/content: 40 \/ 100/i)).toBeInTheDocument();
    expect(within(card()).queryByText("Expected Answer")).not.toBeInTheDocument();
  });

  it("navigates with Next / Previous and the question list, keeping the position in the URL", async () => {
    renderReview();
    await screen.findByText("Reading Q1");
    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    expect(await screen.findByText("Reading Q2")).toBeInTheDocument();
    expect(lastLocation.search).toBe("?q=2");
    fireEvent.click(screen.getByRole("button", { name: /previous/i }));
    expect(await screen.findByText("Reading Q1")).toBeInTheDocument();
    // The question list, coloured by status.
    const q4 = screen.getByTitle(/Question 4 —/);
    expect(q4).toHaveClass("review-qnav-item");
    fireEvent.click(q4);
    expect(await screen.findByText("Bar chart")).toBeInTheDocument();
    expect(screen.getByTitle(/Question 2 — Incorrect/)).toHaveClass("is-incorrect");
    expect(screen.getByTitle(/Question 3 — Not answered/)).toHaveClass("is-unanswered");
  });

  it("switches between skills with the section tabs", async () => {
    renderReview();
    await screen.findByText("Reading Q1");
    fireEvent.click(screen.getByRole("tab", { name: /Speaking/ }));
    expect(await screen.findByText("Bar chart")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /Speaking/ })).toHaveAttribute("aria-selected", "true");
  });

  it("7. a refresh (a fresh mount at the same URL) reopens the same question of the same attempt", async () => {
    const first = renderReview("/mock/review/ts1?q=3");
    await screen.findByText("Reading Q3");
    first.unmount();
    renderReview("/mock/review/ts1?q=3");
    expect(await screen.findByText("Reading Q3")).toBeInTheDocument();
    expect(api.pteCoreMock.review).toHaveBeenLastCalledWith("ts1");
  });

  it("summarises correct / incorrect / not answered counts", async () => {
    renderReview();
    await screen.findByText("Reading Q1");
    const metric = label => screen.getAllByText(label).map(el => el.closest(".metric")).find(Boolean);
    expect(metric("Not answered")).toHaveTextContent("1");
    expect(metric("Incorrect")).toHaveTextContent("2"); // Q2 and the low-scoring Describe Image
  });

  it("marks each task type the way its scorer compares it: blanks, order, highlighted words, dictation", async () => {
    const obj = (number, question, answer, answerKey = {}) => ({
      number, questionId: `t${number}`, question: { _id: `t${number}`, evaluationType: "objective", title: `Task ${number}`, prompt: "Do it.", ...question },
      answerKey: { correctAnswerText: null, correctIndexes: null, corrections: null, ...answerKey }, reference: null,
      submission: answer === undefined ? null : { _id: `x${number}`, answer, evaluationType: "objective", evaluationStatus: "COMPLETED", score: 0, maxScore: 2, mark: 0, feedback: { feedback: [] } }
    });
    api.pteCoreMock.review.mockResolvedValue({
      testSession: { _id: "ts1", status: "COMPLETED", mockNumber: 1, taskPlan: [] },
      items: [
        obj(1, { section: "reading", type: "fill-blanks-dragdrop", passage: "The ____ sat on the ____.", options: ["cat", "mat", "dog"], answer: [0, 1] }, [0, 2], { correctAnswerText: "cat, mat" }),
        obj(2, { section: "reading", type: "fib-dropdown", content: [{ type: "text", value: "It was " }, { type: "blank", options: ["cold", "hot"] }, { type: "text", value: " and " }, { type: "blank", options: ["dry", "wet"] }], answer: [1, 0] }, [1, 1], { correctAnswerText: "hot, dry" }),
        obj(3, { section: "listening", type: "fill-blanks-typed", content: [{ type: "text", value: "We study " }, { type: "blank", answer: "climate" }, { type: "text", value: " and " }, { type: "blank", answer: "rain" }], answer: ["climate", "rain"] }, ["Climate.", "snow"], { correctAnswerText: "climate, rain" }),
        obj(4, { section: "reading", type: "reorder", options: ["Para P", "Para Q", "Para R"], answer: [2, 0, 1] }, [2, 1, 0], { correctAnswerText: "Para R → Para P → Para Q" }),
        obj(5, { section: "listening", type: "highlight-incorrect-words", content: [{ type: "text", value: "The man " }, { type: "word", text: "came", isIncorrect: true, answer: "returned" }, { type: "text", value: " home late" }], answer: [2] }, [0], { correctIndexes: [2], corrections: { 2: "returned" } }),
        obj(6, { section: "listening", type: "write-dictation", answer: "Students must submit today." }, "students must send today")
      ]
    });
    renderReview("/mock/review/ts1?q=1");
    await screen.findByText("Task 1");
    // Drag & drop: blank 1 right (cat), blank 2 wrong (dog) with the correct word (mat) beside it.
    expect(card().querySelector(".review-blank.is-correct")).toHaveTextContent("cat");
    expect(card().querySelector(".review-blank.is-incorrect")).toHaveTextContent("dog");
    expect(card().querySelector(".review-blank.is-key")).toHaveTextContent("mat");

    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    await screen.findByText("Task 2");
    expect(card().querySelector(".review-blank.is-correct")).toHaveTextContent("hot");
    expect(card().querySelector(".review-blank.is-incorrect")).toHaveTextContent("wet");
    expect(card().querySelector(".review-blank.is-key")).toHaveTextContent("dry");

    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    await screen.findByText("Task 3");
    // Typed blanks: case and punctuation ignored, exactly like the scorer ("Climate." counts).
    expect(card().querySelector(".review-blank.is-correct")).toHaveTextContent("Climate.");
    expect(card().querySelector(".review-blank.is-incorrect")).toHaveTextContent("snow");
    expect(card().querySelector(".review-blank.is-key")).toHaveTextContent("rain");

    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    await screen.findByText("Task 4");
    // Reorder: R first is right; Q after R is out of sequence; P after Q is out of sequence too.
    expect(within(card()).getByText("Your order")).toBeInTheDocument();
    expect(within(card()).getByText("Correct order")).toBeInTheDocument();
    expect(within(card()).getAllByText("Out of sequence")).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    await screen.findByText("Task 5");
    // Highlight: "The" picked wrongly; "came" missed, with what the recording said.
    expect(card().querySelector(".review-word.is-incorrect")).toHaveTextContent("The");
    const missed = card().querySelector(".review-word.is-missed");
    expect(missed).toHaveTextContent("came");
    expect(missed).toHaveTextContent("returned");

    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    await screen.findByText("Task 6");
    // Dictation: words compared by position, case and punctuation ignored.
    expect(within(card()).getByText("students must send today")).toBeInTheDocument();
    const hits = [...card().querySelectorAll(".review-word.is-correct")].map(el => el.textContent);
    const misses = [...card().querySelectorAll(".review-word.is-missed")].map(el => el.textContent);
    expect(hits).toEqual(["Students", "must", "today."]);
    expect(misses).toEqual(["submit"]);
  });

  it("5. refuses to show anything for an attempt that is not completed", async () => {
    api.pteCoreMock.review.mockRejectedValue(Object.assign(new Error("Answers can be reviewed once the test has been completed."), { code: "SESSION_NOT_COMPLETED" }));
    renderReview();
    expect(await screen.findByText("This test has not been completed yet")).toBeInTheDocument();
    expect(screen.queryByText("Correct answer")).not.toBeInTheDocument();
  });
});
