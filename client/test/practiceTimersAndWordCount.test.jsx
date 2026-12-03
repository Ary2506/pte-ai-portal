import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import SpeakingTask from "../src/practice/Speaking.jsx";
import { ListeningTask } from "../src/PracticeObjective.jsx";
import { countWords } from "../src/practice/answerLimits.js";

// The three practice improvements:
//   1. Read Aloud / Describe Image — 30s preparation countdown, then a separate 30s answer time.
//   2. Write From Dictation — a live word counter (Email Writing's counting rule).
//   3. Respond to a Situation — recording starts by itself when the question audio ends.

vi.mock("../src/api.js", () => ({ api: { submit: vi.fn(), questionTranscript: vi.fn() } }));

// Top chip beside the question (preparation for Read Aloud / Describe Image), and the answer timer
// in the recording section below.
const cap = () => document.querySelector(".task-meta .speaking-duration-cap")?.textContent || "";
const answerTimer = () => document.querySelector(".record-box__answer-timer")?.textContent || "";
const state = () => document.querySelector(".record-box")?.dataset.state;
const tick = (ms) => act(() => { vi.advanceTimersByTime(ms); });

let stopSpy;
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  stopSpy = vi.fn();
  global.MediaRecorder = class {
    constructor() { this.state = "inactive"; }
    start() { this.state = "recording"; }
    stop() {
      stopSpy();
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["x"], { type: "audio/webm" }) });
      this.onstop?.();
    }
  };
  global.MediaRecorder.isTypeSupported = () => true;
  navigator.mediaDevices = { getUserMedia: vi.fn(() => Promise.resolve({ getTracks: () => [{ stop: vi.fn() }] })) };
  global.URL.createObjectURL = vi.fn(() => "blob:x");
  global.URL.revokeObjectURL = vi.fn();
});
afterEach(() => { vi.useRealTimers(); });

const readAloud = { _id: "ra1", type: "read-aloud", section: "speaking", title: "Read Aloud", prompt: "Read it.", passage: "Some text." };
const describeImage = { _id: "di1", type: "describe-image", section: "speaking", title: "Describe Image", prompt: "Describe it." };

describe("Read Aloud / Describe Image — preparation then answer timer", () => {
  for (const question of [readAloud, describeImage]) {
    it(`${question.type}: 30s preparation starts by itself, then recording starts once with a separate 30s answer timer`, async () => {
      // StrictMode double-runs effects in development: the countdown must still start recording once.
      render(<React.StrictMode><SpeakingTask question={question} /></React.StrictMode>);
      expect(cap()).toContain("Preparation 00:30");
      expect(answerTimer()).toContain("Answer time 00:30"); // waiting, below, beside the recorder
      expect(screen.getByText(/Only your transcript is evaluated/)).toBeInTheDocument();
      expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();

      await tick(10_000);
      expect(cap()).toContain("Preparation 00:20");
      expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();

      await tick(20_000);
      await waitFor(() => expect(state()).toBe("recording"));
      expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
      expect(answerTimer()).toContain("Answer time 00:30");
      expect(cap()).toContain("Preparation 00:00"); // the top timer has finished

      await tick(10_000);
      expect(answerTimer()).toContain("Answer time 00:20");
      expect(cap()).toContain("Preparation 00:00");

      // Answer time over: the recording stops (existing behaviour) and waits to be submitted.
      await tick(20_000);
      await waitFor(() => expect(state()).toBe("recorded"));
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    });
  }

  it("Start Recording during preparation ends preparation and records once", async () => {
    render(<SpeakingTask question={readAloud} />);
    await tick(5_000);
    fireEvent.click(screen.getByText("Start Recording"));
    await waitFor(() => expect(state()).toBe("recording"));
    expect(answerTimer()).toContain("Answer time");
    expect(cap()).toContain("Preparation 00:00");
    await tick(40_000); // past where preparation would have ended
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
  });

  it("leaving the question during preparation leaves no countdown behind", async () => {
    const { unmount } = render(<SpeakingTask question={readAloud} />);
    await tick(5_000);
    unmount();
    await tick(60_000);
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  });

  it("a new question gets a fresh 30s preparation countdown", async () => {
    const { rerender } = render(<SpeakingTask key="a" question={readAloud} />);
    await tick(12_000);
    expect(cap()).toContain("Preparation 00:18");
    rerender(<SpeakingTask key="b" question={{ ...readAloud, _id: "ra2" }} />);
    expect(cap()).toContain("Preparation 00:30");
  });

  it("Re-do starts a fresh preparation countdown", async () => {
    render(<SpeakingTask question={readAloud} />);
    fireEvent.click(screen.getByText("Start Recording"));
    await waitFor(() => expect(state()).toBe("recording"));
    fireEvent.click(screen.getByText("Stop Recording"));
    await waitFor(() => expect(state()).toBe("recorded"));
    fireEvent.click(screen.getByText("Re-do"));
    await waitFor(() => expect(cap()).toContain("Preparation 00:30"));
  });

  it("is not applied inside a mock test, whose timing is unchanged", () => {
    render(<SpeakingTask question={readAloud} testSessionId="s1" />);
    expect(cap()).toContain("Limit 00:40");
  });
});

describe("Respond to a Situation — recording starts when the question audio ends", () => {
  const rts = { _id: "rts1", type: "respond-to-situation", section: "speaking", title: "Situation", prompt: "Respond.", audioUrl: "/audio/rts/1.mp3" };

  it("does not start before the audio ends, starts once when it does, and ignores a replay", async () => {
    render(<SpeakingTask question={rts} />);
    const audio = document.querySelector("audio.audio");
    expect(cap()).toContain("Limit 00:40"); // existing 40s response timer, unchanged

    fireEvent.play(audio);
    fireEvent.pause(audio); // pausing is not finishing
    await tick(1_000);
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();

    fireEvent.ended(audio);
    await waitFor(() => expect(state()).toBe("recording"));
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    expect(cap()).toMatch(/00:0\d \/ 00:40/);

    fireEvent.ended(audio); // replayed to the end while recording
    await tick(1_000);
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    // The manual controls stay: the student can still stop early.
    expect(screen.getByText("Stop Recording")).toBeInTheDocument();
  });

  it("is not applied inside a mock test", async () => {
    render(<SpeakingTask question={rts} testSessionId="s1" />);
    fireEvent.ended(document.querySelector("audio.audio"));
    await tick(1_000);
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  });
});

describe("Write From Dictation — live word counter", () => {
  const wfd = { _id: "0123456789abcdef01234567", type: "write-dictation", section: "listening", title: "Dictation", prompt: "Type the sentence.", evaluationType: "objective", audioUrl: "/audio/wfd/1.mp3" };
  const words = () => screen.getByTestId("dictation-word-count").textContent;

  it("counts words as the student types, ignoring extra spaces and line breaks", () => {
    render(<ListeningTask question={wfd} />);
    const box = document.querySelector("textarea.answer-area");
    expect(words()).toBe("0");
    fireEvent.change(box, { target: { value: "The" } });
    expect(words()).toBe("1");
    fireEvent.change(box, { target: { value: "  The   students\n\nmust   submit  " } });
    expect(words()).toBe("4");
    fireEvent.change(box, { target: { value: "The students" } });
    expect(words()).toBe("2");
    fireEvent.change(box, { target: { value: "   \n  " } });
    expect(words()).toBe("0");
  });

  it("appears only on Write From Dictation", () => {
    render(<ListeningTask question={{ ...wfd, type: "summarize-spoken-text", evaluationType: "subjective" }} />);
    expect(screen.queryByTestId("dictation-word-count")).toBeNull();
  });

  it("uses Email Writing's counting rule", () => {
    expect(countWords("")).toBe(0);
    expect(countWords("   ")).toBe(0);
    expect(countWords("one")).toBe(1);
    expect(countWords(" one  two\tthree\nfour ")).toBe(4);
  });
});
