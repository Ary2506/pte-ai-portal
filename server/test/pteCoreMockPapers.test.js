import { describe, it, expect } from "vitest";
import request from "supertest";
import { app } from "../src/app.js";
import { createUser } from "./helpers.js";
import Question from "../src/models/Question.js";
import MockPaper from "../src/models/MockPaper.js";
import TestSession from "../src/models/TestSession.js";
import { PTE_CORE_MOCK_PLAN, PTE_CORE_MOCK_COUNT, inSectionOrder, withAttemptLimits } from "../src/pteCoreMockPlan.js";

// What an attempt at a stored paper issues: the paper's own questions, in section order
// (Speaking -> Writing -> Reading -> Listening), with one Summarize Spoken Text (the paper's first).
// The stored paper itself keeps its build order and every question.
const issuedOrder = paper => {
  const ordered = inSectionOrder(paper.taskPlan, paper.questionIds);
  return withAttemptLimits(ordered.taskPlan, ordered.questionIds).questionIds.map(String);
};

// PTE Core Mock Test 1-5: five fixed papers. Re-attempting a mock gives exactly the same questions
// in the same order; no question appears in two mocks; every task's count is within its range; and
// only active questions are ever issued.

async function loginAs(user) {
  const res = await request(app).post("/api/auth/signin").send({ username: user.username, password: "password123" });
  return res.body.token;
}

/** `perTask(task)` active questions for every task in the plan, plus a few inactive ones. */
async function seedBank(perTask) {
  const docs = [];
  for (const task of PTE_CORE_MOCK_PLAN) {
    for (let i = 0; i < perTask(task); i++) {
      docs.push({ section: task.section, type: task.type, title: `${task.type} ${i}`, prompt: "Do the task.", evaluationType: "objective", active: true });
    }
    docs.push({ section: task.section, type: task.type, title: `${task.type} inactive`, prompt: "Do the task.", evaluationType: "objective", active: false });
  }
  await Question.insertMany(docs);
}

async function startMock(token, mockNumber) {
  return request(app).post("/api/pte-core-mock").set("Authorization", `Bearer ${token}`).send({ mockNumber });
}

const ids = res => res.body.questions.map(q => String(q._id));

describe("PTE Core Mock Test 1-5 — fixed papers", () => {
  it("lists five mocks, builds five non-overlapping papers within the ranges, and repeats a paper exactly on re-attempt", async () => {
    await seedBank(task => task.max * PTE_CORE_MOCK_COUNT);
    const user = await createUser();
    const token = await loginAs(user);

    const plan = await request(app).get("/api/pte-core-mock/plan").set("Authorization", `Bearer ${token}`);
    expect(plan.status).toBe(200);
    expect(plan.body.mocks.map(m => m.number)).toEqual([1, 2, 3, 4, 5]);
    expect(plan.body.mocks.every(m => m.ready && !m.built)).toBe(true);
    // The GET stored nothing.
    expect(await MockPaper.countDocuments()).toBe(0);

    const first = await startMock(token, 1);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.testSession.mockNumber).toBe(1);
    expect(await MockPaper.countDocuments()).toBe(5);

    // Every task's count is within its range, tasks are in plan order, and only active questions.
    const papers = await MockPaper.find().sort({ number: 1 }).lean();
    const inactive = new Set((await Question.find({ active: false }).select("_id").lean()).map(q => String(q._id)));
    const seen = new Set();
    for (const paper of papers) {
      expect(paper.taskPlan.map(t => `${t.section}:${t.type}`)).toEqual(PTE_CORE_MOCK_PLAN.map(t => `${t.section}:${t.type}`));
      // Every task takes its range's upper limit, so every mock is the same size.
      for (const task of paper.taskPlan) expect(task.issued).toBe(task.max);
      expect(paper.questionIds.length).toBe(PTE_CORE_MOCK_PLAN.reduce((a, t) => a + t.max, 0));
      expect(paper.questionIds.length).toBe(paper.taskPlan.reduce((a, t) => a + t.issued, 0));
      for (const id of paper.questionIds) {
        expect(seen.has(String(id))).toBe(false); // no question in two mocks
        expect(inactive.has(String(id))).toBe(false);
        seen.add(String(id));
      }
    }
    // Each question sits in its own task's slot.
    const byId = new Map((await Question.find().lean()).map(q => [String(q._id), q]));
    let at = 0;
    for (const task of papers[0].taskPlan) {
      for (let i = 0; i < task.issued; i++, at++) {
        const q = byId.get(String(papers[0].questionIds[at]));
        expect(`${q.section}:${q.type}`).toBe(`${task.section}:${task.type}`);
      }
    }
    expect(ids(first)).toEqual(issuedOrder(papers[0]));

    // Re-attempt: the very same questions, in the same order.
    const again = await startMock(token, 1);
    expect(again.status).toBe(201);
    expect(ids(again)).toEqual(ids(first));

    // Another student gets the same Mock Test 1; Mock Test 2 is a different paper.
    const other = await loginAs(await createUser());
    expect(ids(await startMock(other, 1))).toEqual(ids(first));
    const second = await startMock(token, 2);
    expect(ids(second)).toEqual(issuedOrder(papers[1]));
    expect(ids(second).some(id => ids(first).includes(id))).toBe(false);

    // Papers were built once: re-attempts never rebuilt them.
    const after = await MockPaper.find().sort({ number: 1 }).lean();
    expect(after.map(p => p.questionIds.map(String))).toEqual(papers.map(p => p.questionIds.map(String)));
  });

  it("swaps a deactivated question for an unused active one of the same task, and keeps the rest", async () => {
    await seedBank(task => task.max * PTE_CORE_MOCK_COUNT + 2);
    const token = await loginAs(await createUser());
    const original = ids(await startMock(token, 3));

    await Question.updateOne({ _id: original[0] }, { $set: { active: false } });
    const res = await startMock(token, 3);
    expect(res.status).toBe(201);
    const now = ids(res);
    expect(now.length).toBe(original.length);
    expect(now[0]).not.toBe(original[0]);
    expect(now.slice(1)).toEqual(original.slice(1));
    const replacement = await Question.findById(now[0]).lean();
    const removed = await Question.findById(original[0]).lean();
    expect(replacement.active).toBe(true);
    expect(`${replacement.section}:${replacement.type}`).toBe(`${removed.section}:${removed.type}`);
    // Not taken from another mock.
    const others = (await MockPaper.find({ number: { $ne: 3 } }).lean()).flatMap(p => p.questionIds.map(String));
    expect(others).not.toContain(now[0]);
    // Stored, so the next attempt agrees.
    expect(ids(await startMock(token, 3))).toEqual(now);
  });

  it("with a small bank, still builds all five full-size mocks, reusing questions only once unused ones run out", async () => {
    await seedBank(task => task.max * 2 + 1); // two full mocks' worth of unique questions, plus one
    const token = await loginAs(await createUser());
    const plan = await request(app).get("/api/pte-core-mock/plan").set("Authorization", `Bearer ${token}`);
    expect(plan.body.mocks.every(m => m.ready)).toBe(true);

    expect((await startMock(token, 3)).status).toBe(201);
    const papers = await MockPaper.find().sort({ number: 1 }).lean();
    expect(papers.length).toBe(5);
    const size = PTE_CORE_MOCK_PLAN.reduce((a, t) => a + t.max, 0);
    for (const paper of papers) {
      expect(paper.questionIds.length).toBe(size); // never smaller
      expect(new Set(paper.questionIds.map(String)).size).toBe(size); // never a repeat inside one mock
    }
    // Every active question in the bank was used before any was reused...
    const active = await Question.countDocuments({ active: true });
    const distinct = new Set(papers.flatMap(p => p.questionIds.map(String)));
    expect(distinct.size).toBe(active);
    // ...and reuse is spread evenly: no question is used more than once more than any other.
    const uses = new Map();
    for (const id of papers.flatMap(p => p.questionIds.map(String))) uses.set(id, (uses.get(id) || 0) + 1);
    const byTask = new Map();
    const docs = await Question.find({ active: true }).lean();
    for (const q of docs) {
      const key = `${q.section}:${q.type}`;
      if (!byTask.has(key)) byTask.set(key, []);
      byTask.get(key).push(uses.get(String(q._id)) || 0);
    }
    for (const counts of byTask.values()) expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
    // Mock 1 and Mock 2, built first, still share nothing.
    const one = new Set(papers[0].questionIds.map(String));
    expect(papers[1].questionIds.some(id => one.has(String(id)))).toBe(false);
    // Re-attempts stay fixed.
    expect(ids(await startMock(token, 5))).toEqual(issuedOrder(papers[4]));
  });

  it("refuses only when a task has fewer active questions in total than one mock needs", async () => {
    await seedBank(task => (task.type === "repeat-sentence" ? task.max - 1 : task.max * PTE_CORE_MOCK_COUNT));
    const token = await loginAs(await createUser());
    const plan = await request(app).get("/api/pte-core-mock/plan").set("Authorization", `Bearer ${token}`);
    expect(plan.body.mocks.every(m => !m.ready)).toBe(true);
    expect(plan.body.mocks[0].shortfalls.map(s => s.type)).toEqual(["repeat-sentence"]);
    const refused = await startMock(token, 1);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("MOCK_BANK_INSUFFICIENT");
    expect(await MockPaper.countDocuments()).toBe(0);
  });

  it("when no unused question is left, swaps a deactivated one for another mock's question of the same task", async () => {
    await seedBank(task => task.max * 2); // exactly two mocks' worth: nothing unused once all five exist
    const token = await loginAs(await createUser());
    const original = ids(await startMock(token, 2));
    await Question.updateOne({ _id: original[0] }, { $set: { active: false } });

    const res = await startMock(token, 2);
    expect(res.status).toBe(201);
    const now = ids(res);
    expect(now.slice(1)).toEqual(original.slice(1));
    expect(now[0]).not.toBe(original[0]);
    expect(new Set(now).size).toBe(now.length); // not a question already in this mock
    const replacement = await Question.findById(now[0]).lean();
    expect(replacement.active).toBe(true);
    expect(replacement.type).toBe((await Question.findById(original[0]).lean()).type);
  });

  it("rebuilds, once, a paper stored under an older plan so all five mocks match", async () => {
    await seedBank(task => task.max * PTE_CORE_MOCK_COUNT);
    const someQuestion = await Question.findOne({ active: true }).lean();
    await MockPaper.create({ number: 1, planSignature: "an-older-plan", taskPlan: [], questionIds: [someQuestion._id] });
    const token = await loginAs(await createUser());

    const res = await startMock(token, 1);
    expect(res.status).toBe(201);
    expect(res.body.questions.length).toBe(PTE_CORE_MOCK_PLAN.reduce((a, t) => a + t.max, 0));
    expect(await MockPaper.countDocuments({ number: 1 })).toBe(1);
    const sizes = (await MockPaper.find().lean()).map(p => p.questionIds.length);
    expect(new Set(sizes).size).toBe(1);
    // And from then on it is fixed.
    expect(ids(await startMock(token, 1))).toEqual(ids(res));
  });

  it("rejects a mock number outside 1-5", async () => {
    await seedBank(task => task.max);
    const token = await loginAs(await createUser());
    for (const bad of [0, 6, "x", undefined]) {
      expect((await startMock(token, bad)).status).toBe(400);
    }
    expect(await TestSession.countDocuments()).toBe(0);
  });

  it("reports each student's own attempts and last score per mock", async () => {
    await seedBank(task => task.max * PTE_CORE_MOCK_COUNT);
    const token = await loginAs(await createUser());
    const started = await startMock(token, 4);
    const done = await request(app).post(`/api/pte-core-mock/${started.body.testSession._id}/complete`).set("Authorization", `Bearer ${token}`);
    expect(done.status).toBe(200);
    const plan = await request(app).get("/api/pte-core-mock/plan").set("Authorization", `Bearer ${token}`);
    const four = plan.body.mocks.find(m => m.number === 4);
    expect(four.attempts).toBe(1);
    expect(four.lastResult.totalMaxScore).toBe(started.body.questions.length);
    expect(plan.body.mocks.find(m => m.number === 1).attempts).toBe(0);
  });
});
