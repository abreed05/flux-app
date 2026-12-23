import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";

import { jobConsumer } from "../lib/queue.js";

// Stands in for an amqplib channel: records cancels and lets a test deliver jobs.
function fakeChannel(tag, { onCancel } = {}) {
  let deliver;
  return {
    cancelled: [],
    async prefetch() {},
    async consume(_queue, callback) { deliver = callback; return { consumerTag: tag }; },
    async cancel(consumerTag) { this.cancelled.push(consumerTag); await onCancel?.(); },
    send(job) { deliver({ content: Buffer.from(JSON.stringify(job)) }); },
  };
}

// A handler whose jobs finish only when the test says so.
function manualHandler() {
  const jobs = [];
  const handler = (job) => new Promise((resolve, reject) => jobs.push({ job, resolve, reject }));
  return { jobs, handler };
}

async function isPending(promise) {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 5; i++) await tick();
  return !settled;
}

test("drain stops new jobs and waits for the running one", async () => {
  const { jobs, handler } = manualHandler();
  const channel = fakeChannel("a");
  const consumer = jobConsumer(2, handler);
  await consumer.setup(channel);
  channel.send({ n: 1 });

  const drained = consumer.drain();
  assert.equal(await isPending(drained), true);
  assert.deepEqual(channel.cancelled, ["a"]);

  jobs[0].resolve();
  await drained;
});

test("drain waits for a job delivered while the cancel is in flight", async () => {
  const { jobs, handler } = manualHandler();
  const channel = fakeChannel("a", { onCancel: () => channel.send({ n: 1 }) });
  const consumer = jobConsumer(2, handler);
  await consumer.setup(channel);

  const drained = consumer.drain();
  assert.equal(await isPending(drained), true);
  assert.equal(jobs.length, 1);

  jobs[0].resolve();
  await drained;
});

test("after a reconnect, drain cancels on the newest channel", async () => {
  const before = fakeChannel("old");
  const after = fakeChannel("new");
  const consumer = jobConsumer(2, async () => {});
  await consumer.setup(before);
  await consumer.setup(after);

  await consumer.drain();
  assert.deepEqual(before.cancelled, []);
  assert.deepEqual(after.cancelled, ["new"]);
});

test("drain returns at once when nothing is running", async () => {
  const consumer = jobConsumer(2, async () => {});
  await consumer.setup(fakeChannel("a"));
  assert.equal(await isPending(consumer.drain()), false);
});

test("a failing handler or cancel does not make drain fail", async () => {
  const { jobs, handler } = manualHandler();
  const channel = fakeChannel("a", { onCancel: () => { throw new Error("channel closed"); } });
  const consumer = jobConsumer(2, handler);
  await consumer.setup(channel);
  channel.send({ n: 1 });

  const drained = consumer.drain();
  assert.equal(await isPending(drained), true);
  jobs[0].reject(new Error("boom"));
  await drained;
});
