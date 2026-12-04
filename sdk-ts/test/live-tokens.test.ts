import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openEvents } from "../../engine/test/support/events.js";
import { waitFor } from "../../engine/test/support/wait.js";
import type { Worker } from "../src/worker.js";
import { workflow } from "../src/workflow.js";
import { createTestDatabase, runStatus, TestEngine, type TestDatabase } from "./support/engine.js";

let db: TestDatabase;
let engine: TestEngine;
let worker: Worker | undefined;

beforeAll(async () => {
  db = await createTestDatabase();
  engine = await TestEngine.start(db);
});

afterAll(async () => {
  await worker?.stop();
  await engine.stop();
  await db.drop();
});

describe("a model call followed live", () => {
  it("shows its text on the run's event stream as the model produces it", async () => {
    let watched = false;
    const words = ["Durable ", "execution ", "for ", "agents."];
    const agent = workflow("writer", async (ctx) =>
      ctx.llm("draft", async (stream) => {
        // A model that keeps producing until someone is watching, then finishes its answer.
        while (!watched) {
          stream.token("…");
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        for (const word of words) {
          stream.token(word);
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
        return { output: words.join(""), model: "m", inputTokens: 3, outputTokens: 4 };
      }),
    );
    worker = engine.worker({ workflows: [agent], queue: "writer-q" });
    const runId = await engine.trigger("writer", "writer-q", {});
    const events = await openEvents(engine.url, runId);
    let text = "";
    try {
      // Text arrives once the engine knows the run is watched; then the words follow.
      for (let event = await events.next(); event !== undefined; event = await events.next()) {
        if (event.event === "token") {
          watched = true;
          const { data } = event;
          if (typeof data === "object" && data !== null && "text" in data)
            text += String(data.text);
        }
        if (event.event === "end") break;
      }
    } finally {
      events.close();
    }

    await waitFor(async () => (await runStatus(db, runId)).status === "succeeded", "the run");
    expect(text.replaceAll("…", "")).toBe(words.join(""));
  });
});
