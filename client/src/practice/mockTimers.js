import { useEffect } from "react";
import { safeLocal } from "../safeStorage.js";

// PTE Core Mock Test only (pages/CoreMock.jsx): the per-question timers for Speaking and Writing.
//
// Speaking: 30 seconds to prepare, then 30 seconds of recording. Writing: 10 minutes per question.
//
// Each timer is stored as an absolute deadline per attempt and question, never as a countdown, so a
// page refresh carries on from the time that is actually left, and a deadline that has passed stays
// passed: refreshing can never restart a timer or give a question more time. Everything for one
// attempt lives under one key, removed when the attempt is finished.

export const MOCK_SPEAKING_PREP_SECONDS = 30;
export const MOCK_SPEAKING_ANSWER_SECONDS = 30;
export const MOCK_WRITING_SECONDS = 10 * 60;
// Section timers (pages/CoreMock.jsx), stored the same way under "section:<group>": one 30-minute
// timer for the whole Reading section, 10 minutes for Summarize Spoken Text, and one 23-minute timer
// shared by every other Listening question.
export const MOCK_READING_SECONDS = 30 * 60;
export const MOCK_SST_SECONDS = 10 * 60;
export const MOCK_LISTENING_SECONDS = 23 * 60;

const keyFor = (sessionId) => `pte_core_mock_timers_${sessionId}`;

function readAll(sessionId) {
  try {
    const stored = JSON.parse(safeLocal.getItem(keyFor(sessionId)) || "{}");
    return stored && typeof stored === "object" ? stored : {};
  } catch {
    return {};
  }
}

/** The stored deadlines for one question (an empty object when none has started yet). */
export function readQuestionTimer(sessionId, questionId) {
  if (!sessionId || !questionId) return {};
  return { ...(readAll(sessionId)[questionId] || {}) };
}

/** Merges `patch` into one question's stored deadlines and returns the result. */
export function writeQuestionTimer(sessionId, questionId, patch) {
  if (!sessionId || !questionId) return { ...patch };
  const all = readAll(sessionId);
  const next = { ...(all[questionId] || {}), ...patch };
  all[questionId] = next;
  safeLocal.setItem(keyFor(sessionId), JSON.stringify(all));
  return next;
}

/** Forgets every timer of one attempt (called when the attempt is finished). */
export function clearMockTimers(sessionId) {
  if (sessionId) safeLocal.removeItem(keyFor(sessionId));
}

/**
 * Hands the mock's Next button what this question must do before the test moves on: `handler`
 * resolves to true (move on), false (stay) or "confirm-unanswered" (ask before leaving an
 * unanswered question that cannot be returned to). Re-registered after every render so it always
 * sees the current answer, and removed when the question goes away. A no-op without `ref`.
 */
export function useMockNext(ref, handler) {
  useEffect(() => {
    if (!ref) return undefined;
    ref.current = handler;
    return () => { if (ref.current === handler) ref.current = null; };
  });
}
