import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.OUTPUT_DIR = await mkdtemp(join(tmpdir(), "flux-store-"));
const { readSettledJobs, writeJobResult } = await import("../lib/store.js");

test("settled jobs are returned only when every slot has a result", async () => {
  assert.equal(await readSettledJobs("run-1", [0, 1]), null);
  await writeJobResult("run-1", 0, { index: 0, status: "done" });
  assert.equal(await readSettledJobs("run-1", [0, 1]), null);
  await writeJobResult("run-1", 1, { index: 1, status: "failed", error: "x" });
  assert.deepEqual((await readSettledJobs("run-1", [0, 1])).map((j) => j.status), ["done", "failed"]);
});
