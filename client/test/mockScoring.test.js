// PTE Core Mock Test scoring (client/src/analytics/mockScoring.js): every skill scored 0–90 as
// (sum of question credits ÷ questions issued) × 90; overall = the average of the four. In-memory
// synthetic attempts only — no server, no database.
import { describe, it, expect } from "vitest";
import { scoreMockAttempt, SCORE_MAX } from "../src/analytics/mockScoring.js";

const SECTIONS = ["speaking", "writing", "reading", "listening"];

/**
 * A synthetic completed attempt. `counts` = questions issued per section; `answer(section, i)`
 * returns a row's fields for question i of that section, or null when it was not answered.
 */
function attempt(counts, answer) {
  const questionIds = [];
  const taskPlan = [];
  const rows = [];
  for (const section of SECTIONS) {
    const n = counts[section];
    taskPlan.push({ section, type: `${section}-task`, issued: n });
    for (let i = 0; i < n; i++) {
      const id = `${section}-${i}`;
      questionIds.push(id);
      const fields = answer(section, i);
      if (fields) rows.push({ _id: `r-${id}`, question: id, section, type: `${section}-task`, evaluationStatus: "COMPLETED", ...fields });
    }
  }
  return { testSession: { questionIds, taskPlan, totalQuestions: questionIds.length }, rows };
}

const score = (counts, answer) => {
  const { testSession, rows } = attempt(counts, answer);
  return scoreMockAttempt(testSession, rows);
};
const bySkill = result => Object.fromEntries(result.skills.map(s => [s.key, s.score]));
const MOCK_52 = { speaking: 26, writing: 3, reading: 13, listening: 10 };
const ONE_EACH = { speaking: 1, writing: 1, reading: 1, listening: 1 };

describe("PTE Core mock scoring — every skill and the overall out of 90", () => {
  it("scores on one scale: 90", () => {
    expect(SCORE_MAX).toBe(90);
  });

  it("1. all four sections perfect = 90/90 each and 90/90 overall", () => {
    const r = score(MOCK_52, () => ({ score: 1, maxScore: 1 }));
    expect(bySkill(r)).toEqual({ listening: 90, reading: 90, speaking: 90, writing: 90 });
    expect(r.skills.every(s => s.outOf === 90)).toBe(true);
    expect(r.overall).toBe(90);
  });

  it("2. all four sections zero = 0/90 overall (all wrong, or nothing answered)", () => {
    const wrong = score(MOCK_52, () => ({ score: 0, maxScore: 1 }));
    expect(Object.values(bySkill(wrong))).toEqual([0, 0, 0, 0]);
    expect(wrong.overall).toBe(0);
    const blank = score(MOCK_52, () => null);
    expect(blank.complete).toBe(true);
    expect(blank.overall).toBe(0);
  });

  it("3. different skill scores average correctly: 72, 80, 68, 80 -> 75", () => {
    // One question per skill, so each skill score is exactly that answer's credit × 90.
    const target = { speaking: 72, writing: 80, reading: 68, listening: 80 };
    const r = score(ONE_EACH, s => ({ score: target[s], maxScore: 90, evaluationType: "subjective" }));
    expect(bySkill(r)).toEqual({ listening: 80, reading: 68, speaking: 72, writing: 80 });
    expect(r.overall).toBe(75);
  });

  it("4. different question counts per skill are scored on their own counts", () => {
    const counts = { speaking: 30, writing: 1, reading: 7, listening: 3 };
    const allRight = score(counts, () => ({ score: 5, maxScore: 5 }));
    expect(Object.values(bySkill(allRight))).toEqual([90, 90, 90, 90]);
    // Only the first question of each skill right: 90 ÷ issued.
    const firstOnly = score(counts, (s, i) => (i === 0 ? { score: 1, maxScore: 1 } : { score: 0, maxScore: 1 }));
    expect(bySkill(firstOnly)).toEqual({ listening: 30, reading: 12.86, speaking: 3, writing: 90 });
    expect(firstOnly.overall).toBe(33.97); // (30 + 12.86 + 3 + 90) ÷ 4 = 33.965 -> 33.97
  });

  it("5. partial credit is normalised by each question's own maximum", () => {
    // Reading: 2 questions — a fill-in-the-blanks 3/5 (credit 0.6) and a choice 1/1 (credit 1).
    // (0.6 + 1) ÷ 2 × 90 = 72.
    const r = score({ speaking: 1, writing: 1, reading: 2, listening: 1 }, (s, i) =>
      (s === "reading" ? (i === 0 ? { score: 3, maxScore: 5 } : { score: 1, maxScore: 1 }) : { score: 0, maxScore: 1 }));
    expect(bySkill(r).reading).toBe(72);
    // A server mark of 0.5 with no score/maxScore counts as half credit.
    const half = score(ONE_EACH, () => ({ mark: 0.5 }));
    expect(half.overall).toBe(45);
  });

  it("6. unanswered questions count as zero", () => {
    // Writing: 4 issued, 1 answered fully, 3 unanswered -> 1 ÷ 4 × 90 = 22.5.
    const r = score({ speaking: 1, writing: 4, reading: 1, listening: 1 }, (s, i) => (s === "writing" && i > 0 ? null : { score: 1, maxScore: 1 }));
    expect(bySkill(r).writing).toBe(22.5);
    expect(r.counts.notAttempted).toBe(3);
  });

  it("7. a pending evaluation marks its skill Pending and withholds the overall score", () => {
    const r = score(MOCK_52, (s, i) => (s === "speaking" && i === 0
      ? { score: null, maxScore: 90, evaluationStatus: "PROCESSING" }
      : { score: 1, maxScore: 1 }));
    const speaking = r.skills.find(s => s.key === "speaking");
    expect(speaking.status).toBe("pending");
    expect(speaking.score).toBeNull(); // not a zero
    expect(r.overall).toBeNull();
    expect(r.complete).toBe(false);
    expect(r.skills.find(s => s.key === "reading").score).toBe(90); // finished skills still shown
  });

  it("8. a failed evaluation follows the existing policy: skill incomplete (not zero), no overall", () => {
    const r = score(MOCK_52, (s, i) => (s === "writing" && i === 0
      ? { score: 0, maxScore: 90, evaluationStatus: "FAILED" }
      : { score: 1, maxScore: 1 }));
    const writing = r.skills.find(s => s.key === "writing");
    expect(writing.status).toBe("failed");
    expect(writing.score).toBeNull();
    expect(r.overall).toBeNull();
  });

  it("missing or invalid scoring data is never turned into a completed score", () => {
    const r = score(ONE_EACH, s => (s === "listening" ? { score: null, maxScore: null } : { score: 1, maxScore: 1 }));
    expect(r.skills.find(s => s.key === "listening").status).toBe("missing");
    expect(r.overall).toBeNull();
  });

  it("9. the overall is always the average of the four displayed (2-decimal) skill scores", () => {
    const counts = { speaking: 26, writing: 3, reading: 13, listening: 7 };
    const fractions = [1, 0.5, 0.3333, 0, 0.6667, 0.25, 0.9];
    for (let seed = 0; seed < 300; seed++) {
      const r = score(counts, (s, i) => {
        const f = fractions[(seed * 7 + i * 3 + s.length) % fractions.length];
        return (seed + i) % 5 === 0 ? null : { score: Math.round(f * 90), maxScore: 90 };
      });
      const shown = r.skills.map(s => s.score);
      for (const value of shown) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(90);
        expect(Number(value.toFixed(2))).toBe(value); // at most two decimals
      }
      const averageOfShown = Math.round(shown.reduce((a, b) => a + Math.round(b * 100), 0) / 4) / 100;
      expect(r.overall).toBe(averageOfShown);
      expect(Number(r.overall.toFixed(2))).toBe(r.overall);
    }
  });

  it("counts each question once and ignores answers to questions the attempt did not issue", () => {
    const { testSession, rows } = attempt({ speaking: 1, writing: 1, reading: 2, listening: 1 }, () => ({ score: 1, maxScore: 1 }));
    const extra = [
      { ...rows[2], _id: "dup", createdAt: "2000-01-01", score: 0 },   // an older duplicate of reading-0
      { _id: "stray", question: "not-issued", section: "reading", score: 1, maxScore: 1, evaluationStatus: "COMPLETED" }
    ];
    const current = rows.map(row => ({ ...row, createdAt: "2026-01-01" }));
    const r = scoreMockAttempt(testSession, [...current, ...extra]);
    expect(bySkill(r).reading).toBe(90);
    expect(r.overall).toBe(90);
  });
});
