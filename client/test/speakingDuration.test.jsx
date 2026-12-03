import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import App from "../src/App.jsx";
import { api } from "../src/api.js";

vi.mock("../src/api.js", () => ({
  api: {
    auth: { signin: vi.fn(), me: vi.fn(), logout: vi.fn(() => Promise.resolve()) },
    admin: {
      getStats: vi.fn(), getAuditLog: vi.fn(), createUser: vi.fn(), listUsers: vi.fn(), getUser: vi.fn(),
      updateUser: vi.fn(), setStatus: vi.fn(), setSubscription: vi.fn(), renew: vi.fn(), resetPassword: vi.fn(), revokeSessions: vi.fn()
    },
    dashboard: vi.fn(), plan: vi.fn(), questions: vi.fn(), questionIndex: vi.fn(() => Promise.resolve({ questions: [] })), history: vi.fn(), submit: vi.fn(), retryEvaluation: vi.fn(),
    testSessions: { start: vi.fn(), get: vi.fn(), complete: vi.fn(), list: vi.fn() }
  }
}));

function studentAuthUser() { return { role: "student", name: "Student", username: "pte001" }; }
function renderAt(path, user) {
  localStorage.setItem("pte_token", "test-token");
  localStorage.setItem("pte_user", JSON.stringify(user));
  return render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
}

function speakingQuestion(type, title) {
  return { _id: `${type}-1`, title, prompt: "Speak now.", type, evaluationType: "subjective" };
}

let stopSpy;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.useFakeTimers({ shouldAdvanceTime: true });

  global.navigator.mediaDevices = {
    getUserMedia: vi.fn(() => Promise.resolve({ getTracks: () => [{ stop: vi.fn() }] }))
  };
  stopSpy = vi.fn();
  global.MediaRecorder = class {
    constructor(stream) { this.stream = stream; }
    start() { this.ondataavailable?.({ data: new Blob(["fake-audio-bytes"], { type: "audio/webm" }) }); }
    stop() { stopSpy(); this.onstop?.(); }
  };
});

afterEach(() => {
  vi.useRealTimers();
});

async function startRecording() {
  fireEvent.click(await screen.findByText("Start Recording"));
  await screen.findByText("Stop Recording");
}

// None of these render bare "/speaking" any more: Read Aloud now has its own dedicated,
// locally-curated practice flow (ReadAloudPractice) with its own fixed limit, so it's no longer
// the generic pass-through default tab these tests can rely on. Each test requests its actual
// type explicitly; "respond-to-situation" stands in wherever a prior test used "read-aloud"
// purely to exercise the generic manual-stop/unmount mechanics, not the Read Aloud feature.
describe("Speaking duration cap — per-type limits", () => {
  // DEFAULT_SPEAKING_DURATION_LIMIT is deliberately not covered here any more. Every task in
  // PRACTICE_TASKS.speaking now has an explicit entry in SPEAKING_DURATION_LIMITS, and Practice
  // .jsx renders an empty state for a slug that isn't in the registry at all — so the fallback
  // is unreachable through the routed UI, and the only test that could exercise it would be one
  // asserting on a type a student can never actually open. The constant stays as the safety net
  // for a future task added to the registry without its own entry.
  it("shows the 40s limit for Respond to a Situation", async () => {
    api.questions.mockResolvedValue({ questions: [speakingQuestion("respond-to-situation", "Respond to a Situation")] });
    renderAt("/speaking?type=respond-to-situation", studentAuthUser());
    await screen.findByText("Record your answer");
    expect(document.querySelector(".speaking-duration-cap")).toHaveTextContent("Limit 00:40");
  });

  // Read Aloud and Describe Image practice open on a 30s preparation countdown, followed by a
  // separate 30s answer time (see PREP_TIMED_TASKS in Speaking.jsx).
  it("opens Read Aloud on its 30s preparation countdown", async () => {
    api.questions.mockResolvedValue({ questions: [speakingQuestion("read-aloud", "Read Aloud")] });
    renderAt("/speaking?type=read-aloud", studentAuthUser());
    await screen.findByText("Record your answer");
    expect(document.querySelector(".speaking-duration-cap")).toHaveTextContent("Preparation 00:30");
    // Two timers in two places: preparation above the task, answer time in the recording box.
    expect(document.querySelector(".speaking-duration-cap")).not.toHaveTextContent(/Answer time/);
    expect(document.querySelector(".record-box__answer-timer")).toHaveTextContent("Answer time 00:30");
  });

  it("shows the 30s limit for Repeat Sentence", async () => {
    api.questions.mockResolvedValue({ questions: [speakingQuestion("repeat-sentence", "Repeat Sentence")] });
    renderAt("/speaking?type=repeat-sentence", studentAuthUser());
    await screen.findByText("Record your answer");
    expect(document.querySelector(".speaking-duration-cap")).toHaveTextContent("Limit 00:30");
  });

  it("opens Describe Image on its 30s preparation countdown", async () => {
    api.questions.mockResolvedValue({ questions: [speakingQuestion("describe-image", "Describe Image")] });
    renderAt("/speaking?type=describe-image", studentAuthUser());
    await screen.findByText("Record your answer");
    expect(document.querySelector(".speaking-duration-cap")).toHaveTextContent("Preparation 00:30");
  });

  it("shows the 10s limit for Answer Short Question", async () => {
    api.questions.mockResolvedValue({ questions: [speakingQuestion("answer-short-question", "Answer Short Question")] });
    renderAt("/speaking?type=answer-short-question", studentAuthUser());
    await screen.findByText("Record your answer");
    expect(document.querySelector(".speaking-duration-cap")).toHaveTextContent("Limit 00:10");
  });
});

describe("Speaking duration cap — auto-stop behavior", () => {
  it("automatically stops recording once the type-specific limit is reached (10s for Answer Short Question)", async () => {
    api.questions.mockResolvedValue({ questions: [speakingQuestion("answer-short-question", "Answer Short Question")] });
    renderAt("/speaking?type=answer-short-question", studentAuthUser());
    await startRecording();

    await vi.advanceTimersByTimeAsync(10 * 1000);

    await waitFor(() => expect(screen.getByText("Start Recording")).toBeInTheDocument());
    expect(stopSpy).toHaveBeenCalledTimes(1); // MediaRecorder.stop() called exactly once
    expect(screen.getByRole("button", { name: "Submit for AI Feedback" })).not.toBeDisabled(); // a real blob was produced
  });

  it("does not call stop() a second time from a stale interval tick after auto-stop already fired", async () => {
    api.questions.mockResolvedValue({ questions: [speakingQuestion("answer-short-question", "Answer Short Question")] });
    renderAt("/speaking?type=answer-short-question", studentAuthUser());
    await startRecording();

    await vi.advanceTimersByTimeAsync(30 * 1000); // well past the 10s limit
    expect(stopSpy).toHaveBeenCalledTimes(1);
  });

  it("a manual Stop Recording click before the limit does not later auto-fire a second stop", async () => {
    api.questions.mockResolvedValue({ questions: [speakingQuestion("respond-to-situation", "Respond to a Situation")] });
    renderAt("/speaking?type=respond-to-situation", studentAuthUser());
    await startRecording();

    await vi.advanceTimersByTimeAsync(5 * 1000);
    fireEvent.click(screen.getByText("Stop Recording"));
    expect(stopSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(120 * 1000); // long past the 60s limit — nothing left to fire
    expect(stopSpy).toHaveBeenCalledTimes(1);
  });

  it("stops the interval on unmount instead of leaking it into the next render", async () => {
    api.questions.mockResolvedValue({ questions: [speakingQuestion("respond-to-situation", "Respond to a Situation")] });
    const { unmount } = renderAt("/speaking?type=respond-to-situation", studentAuthUser());
    await startRecording();

    unmount();
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(stopSpy).not.toHaveBeenCalled(); // unmounted before the interval could ever call stop()
  });
});
