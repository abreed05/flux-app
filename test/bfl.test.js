import assert from "node:assert/strict";
import { test } from "node:test";

import { PermanentError, generateWithRetry } from "../lib/bfl.js";
import { MODELS } from "../lib/models.js";

// Fake BFL API. The poll URL names the scenario, so tests can run side by side.
const submissions = {};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
globalThis.fetch = async (url, options = {}) => {
  if (options.method === "POST") {
    const scenario = JSON.parse(options.body).prompt;
    submissions[scenario] = (submissions[scenario] ?? 0) + 1;
    return json({ id: scenario, polling_url: `http://bfl/poll/${scenario}` });
  }
  const [, , , kind, scenario] = String(url).split("/");
  if (kind === "file") return new Response("gone", { status: 404 });
  if (scenario === "poll-breaks") throw new Error("network down");
  if (scenario === "generation-error") return json({ status: "Error" });
  if (scenario === "no-image") return json({ status: "Ready", result: {} });
  return json({ status: "Ready", result: { sample: `http://bfl/file/${scenario}` } });
};
const run = (scenario) => generateWithRetry(MODELS["flux-3-image"], { prompt: scenario });

// By this point BFL has accepted the job, and may have finished and charged for it.
for (const scenario of ["poll-breaks", "no-image", "download-breaks"]) {
  test(`${scenario}: the job is not submitted again`, { concurrency: true }, async () => {
    await assert.rejects(run(scenario), PermanentError);
    assert.equal(submissions[scenario], 1);
  });
}

test("a generation BFL reports as failed is still retried once", async () => {
  await assert.rejects(run("generation-error"));
  assert.equal(submissions["generation-error"], 2);
});
