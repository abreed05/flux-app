import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";

import { connectQueue, jobConsumer } from "../lib/queue.js";

// Stands in for an amqplib channel: records cancels and lets a test deliver jobs.
function fakeChannel(tag, { onCancel } = {}) {
  let deliver;
  return {
    cancelled: [],
    acked: [],
    ack(msg) { this.acked.push(msg); },
    async prefetch() {},
    async consume(_queue, callback) { deliver = callback; return { consumerTag: tag }; },
    async cancel(consumerTag) { this.cancelled.push(consumerTag); await onCancel?.(); },
    sendRaw(msg) { deliver(msg); },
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
  await tick();

  const drained = consumer.drain();
  assert.equal(await isPending(drained), true);
  assert.deepEqual(channel.cancelled, ["a"]);

  jobs[0].resolve();
  await drained;
});

test("a job delivered after shutdown began is left for the next worker", async () => {
  const { jobs, handler } = manualHandler();
  const channel = fakeChannel("a", { onCancel: () => channel.send({ n: 1 }) });
  const consumer = jobConsumer(2, handler);
  await consumer.setup(channel);

  await consumer.drain();
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(jobs.length, 0);
});

test("a job that arrives with the consume reply waits until setup has finished", async () => {
  let ready = false;
  const seen = [];
  const channel = fakeChannel("a");
  const { consume } = channel;
  channel.consume = async (...args) => { const reply = await consume(...args); channel.send({ n: 1 }); return reply; };
  const consumer = jobConsumer(2, async () => { seen.push(ready); });
  await consumer.setup(channel);
  ready = true;
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(seen, [true]);
});

test("a job redelivered while it is still running waits for the first copy", async () => {
  const { jobs, handler } = manualHandler();
  const channel = fakeChannel("a");
  const consumer = jobConsumer(2, handler);
  await consumer.setup(channel);
  const job = { runId: "r", jobIndex: 0 };
  channel.send(job);
  channel.send(job);
  channel.send({ runId: "r", jobIndex: 1 });
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(jobs.map((j) => j.job.jobIndex), [0, 1]);

  jobs[0].resolve();
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(jobs.length, 3);
  jobs[1].resolve();
  jobs[2].resolve();
  await consumer.drain();
});

test("a message that is not JSON is dropped without stopping the worker", async () => {
  const { jobs, handler } = manualHandler();
  const channel = fakeChannel("a");
  const consumer = jobConsumer(2, handler);
  await consumer.setup(channel);
  const bad = { content: Buffer.from("{nope") };
  channel.sendRaw(bad);
  channel.send({ runId: "r", jobIndex: 0 });
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(channel.acked, [bad]);
  assert.equal(jobs.length, 1);
  jobs[0].resolve();
  await consumer.drain();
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
  await tick();

  const drained = consumer.drain();
  assert.equal(await isPending(drained), true);
  jobs[0].reject(new Error("boom"));
  await drained;
});

// connect() resolves only when the test says so, like a broker that is slow to come back.
function slowBroker() {
  const conns = [];
  const connect = () => new Promise((resolve) => conns.push({
    open() {
      const handlers = {};
      const conn = {
        closed: false,
        on(name, fn) { handlers[name] = fn; },
        drop() { handlers.close(); },
        async close() { conn.closed = true; handlers.close?.(); },
        async createChannel() {
          return { on() {}, async assertQueue() {}, async assertExchange() {}, async close() {} };
        },
      };
      resolve(conn);
      return conn;
    },
  }));
  return { conns, connect };
}

test("shutdown during a reconnect does not start taking jobs again", async () => {
  const { conns, connect } = slowBroker();
  let setups = 0;
  const connecting = connectQueue({ connect, delay: 1, setup: async () => { setups++; } });
  const first = conns[0].open();
  const q = await connecting;
  assert.equal(setups, 1);

  first.drop();
  while (conns.length < 2) await tick();
  await q.close();
  const second = conns[1].open();
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(setups, 1);
  assert.equal(second.closed, true);
});

test("shutdown before the first connection gives up", async () => {
  const { conns, connect } = slowBroker();
  const before = process.listenerCount("SIGTERM");
  const connecting = connectQueue({ connect, delay: 1, setup: async () => assert.fail("must not consume") });
  assert.equal(process.listenerCount("SIGTERM"), before + 1);
  process.emit("SIGTERM");
  conns[0].open();
  await assert.rejects(connecting, /shutting down/);
});
