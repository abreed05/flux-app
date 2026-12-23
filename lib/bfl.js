import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { withSpan } from "./tracing.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ---- tiny .env loader (no dependencies) --------------------------------
try {
  const env = readFileSync(join(__dirname, "..", ".env"), "utf8");
  for (const line of env.split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
} catch {
  /* no .env file — rely on real environment variables */
}

export const API_KEY = process.env.BFL_API_KEY;
export const BASE_URL = (process.env.BFL_BASE_URL || "https://api.bfl.ai").replace(/\/$/, "");

// FLUX.2 takes up to 8 reference images as input_image, input_image_2 … input_image_8;
// FLUX 3 takes up to 10 as one `images` array. MAX_INPUT_IMAGES is the largest any
// model accepts; each model's own limit is model.maxImages.
export const MAX_INPUT_IMAGES = 10;
export const INPUT_IMAGE_KEYS = Array.from({ length: 8 }, (_, i) =>
  i === 0 ? "input_image" : `input_image_${i + 1}`);

// ---- model registry -----------------------------------------------------
// Each model maps to its API path, the parameters it accepts, and pricing.
// Slugs follow the documented FLUX.2 pattern; adjust here if BFL changes them.
//
// FLUX.2 price is an ESTIMATE (USD), megapixel-based, mirroring BFL's model:
//   cost = firstMp + max(0, outputMP - 1) * extraMp + inputMP * inputMp
// Known exactly for [max] (first $0.07 / extra $0.03 / input $0.03); the others
// use the published "from" 1-MP price with an approximate extra-MP rate.
// FLUX 3 is a flat price per image by `resolution` tier (price.tiers).
// 1 credit = $0.01. Confirm exact figures at https://bfl.ai/pricing.
const COMMON_PARAMS = ["prompt", "negative_prompt", ...INPUT_IMAGE_KEYS, "seed", "width", "height",
  "aspect_ratio", "output_format"];
export const MODELS = {
  // FLUX 3 rejects unknown fields with 422, so this list is exactly its schema
  // (minus `version`, which only takes "latest"). Bounding boxes and edit
  // targets are a JSON list at the end of the prompt, not separate fields.
  "flux-3-image": {
    label: "FLUX 3 Image  (edits, layouts, up to 4K)",
    path: "/v1/flux-3-image",
    imagesField: "images",
    maxImages: 10,
    requiresPrompt: true,
    supports: new Set(["prompt", "images", "aspect_ratio", "resolution", "safety_tolerance", "grounding"]),
    price: { tiers: { "768sq": 0.041, "1k": 0.048, "1.5k": 0.07, "2k": 0.10, "4k": 0.607 } },
  },
  "flux-2-flex": {
    label: "FLUX.2 [flex]  (steps + guidance control)",
    path: "/v1/flux-2-flex",
    maxImages: 8,
    supports: new Set([...COMMON_PARAMS, "guidance", "steps", "prompt_upsampling", "safety_tolerance"]),
    ranges: { guidance: [1, 10, 2.5], steps: [1, 50, 28] },
    price: { firstMp: 0.05, extraMp: 0.02, inputMp: 0.03 },
  },
  "flux-2-pro": {
    label: "FLUX.2 [pro]",
    path: "/v1/flux-2-pro",
    maxImages: 8,
    supports: new Set([...COMMON_PARAMS, "prompt_upsampling", "safety_tolerance"]),
    price: { firstMp: 0.03, extraMp: 0.015, inputMp: 0.03 },
  },
  "flux-2-klein-9b": {
    label: "FLUX.2 [klein] 9B  (open, fast)",
    path: "/v1/flux-2-klein-9b",
    maxImages: 8,
    supports: new Set([...COMMON_PARAMS, "guidance", "steps"]),
    ranges: { guidance: [1, 10, 2.5], steps: [1, 50, 28] },
    price: { firstMp: 0.015, extraMp: 0.01, inputMp: 0.03 },
  },
  "flux-2-max": {
    label: "FLUX.2 [max]  (highest quality)",
    path: "/v1/flux-2-max",
    maxImages: 8,
    supports: new Set([...COMMON_PARAMS, "prompt_upsampling", "safety_tolerance"]),
    price: { firstMp: 0.07, extraMp: 0.03, inputMp: 0.03 },
  },
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Estimate the cost (USD) of one image from its request params + reference input.
export function estimateCost(model, params = {}, inputMp = 0) {
  const p = model.price;
  if (p.tiers) return p.tiers[params.resolution] ?? p.tiers["1k"];
  const { width, height } = params;
  const outMp = ((width || 1024) * (height || 1024)) / 1_000_000;
  return p.firstMp + Math.max(0, outMp - 1) * p.extraMp + inputMp * p.inputMp;
}

// Statuses the API can settle on besides Ready. Anything moderated is
// permanent — resubmitting the same prompt just gets moderated again.
const TERMINAL_STATUSES = new Set(["Error", "Failed", "Request Moderated", "Content Moderated", "Task not found"]);
const RETRYABLE_HTTP = new Set([408, 429, 500, 502, 503, 504]);

export class PermanentError extends Error {}

// fetch with exponential backoff on network errors and retryable HTTP statuses.
export async function fetchWithRetry(url, options, { attempts = 4, baseDelay = 800 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(baseDelay * 2 ** (i - 1) + Math.random() * 300);
    try {
      const res = await fetch(url, options);
      if (!RETRYABLE_HTTP.has(res.status)) return res;
      lastErr = new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
    } catch (e) {
      lastErr = e; // network error / timeout — retry
    }
  }
  throw lastErr;
}

// Remaining account balance: 1 credit = $0.01.
export async function getCredits() {
  const res = await fetchWithRetry(`${BASE_URL}/v1/credits`, {
    headers: { "x-key": API_KEY, accept: "application/json" },
  }, { attempts: 2 });
  if (!res.ok) throw new Error(`Credits lookup failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return res.json(); // { credits }
}

// Span attributes for one generation. Phoenix reads the OpenInference keys
// (openinference.*, llm.*, input.value) and Langfuse the langfuse.* ones, so
// both show the prompt, model and estimated cost. Reference images are left
// out — they are megabytes of base64.
function generationAttributes(model, payload) {
  const { prompt, negative_prompt, ...rest } = payload;
  const params = Object.fromEntries(Object.entries(rest)
    .filter(([k]) => k !== "images" && !INPUT_IMAGE_KEYS.includes(k)));
  const inputImages = (payload.images?.length ?? 0) + INPUT_IMAGE_KEYS.filter((k) => k in payload).length;
  // Input megapixels aren't known here, so this covers output resolution only.
  const cost = estimateCost(model, payload);
  return {
    "openinference.span.kind": "LLM",
    "langfuse.observation.type": "generation",
    "llm.model_name": model.path.split("/").pop(),
    "llm.invocation_parameters": JSON.stringify(params),
    "input.value": prompt || "",
    "langfuse.observation.cost_details": JSON.stringify({ total: +cost.toFixed(4) }),
    "flux.estimated_cost_usd": +cost.toFixed(4),
    "flux.input_images": inputImages,
    ...(negative_prompt ? { "flux.negative_prompt": negative_prompt } : {}),
  };
}

// Poll until Ready (result URLs expire, so we grab it promptly). Anything not
// Ready or terminal — Pending, Reasoning (FLUX 3), Generating — keeps polling.
// Transient poll failures (gateway blips, non-JSON bodies) don't kill the
// job — only a run of consecutive failures does.
async function pollResult(pollUrl, span) {
  const deadline = Date.now() + 300_000; // FLUX 3 reasons first, and 4K takes a while
  let pollFailures = 0;
  let polls = 0;
  while (Date.now() < deadline) {
    await sleep(1500);
    span.setAttribute("flux.polls", ++polls);
    let data;
    try {
      const poll = await fetch(pollUrl, { headers: { "x-key": API_KEY, accept: "application/json" } });
      data = await poll.json();
      pollFailures = 0;
    } catch (e) {
      if (++pollFailures >= 5) throw new PermanentError(`Polling failed repeatedly: ${e.message || e}`);
      continue;
    }
    if (data.status === "Ready") return data;
    if (TERMINAL_STATUSES.has(data.status)) {
      span.setAttribute("flux.bfl_status", data.status);
      const msg = `Generation ${data.status}: ${JSON.stringify(data.details ?? data)}`;
      throw data.status.includes("Moderated") ? new PermanentError(msg) : new Error(msg);
    }
  }
  throw new PermanentError("Timed out waiting for the image.");
}

// Submit one job, poll until Ready, and return the downloaded image bytes.
export function generateOne(model, payload) {
  return withSpan("bfl.generate", generationAttributes(model, payload), async (span) => {
    const submit = await withSpan("bfl.submit", {}, () => fetchWithRetry(`${BASE_URL}${model.path}`, {
      method: "POST",
      headers: { "x-key": API_KEY, "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload),
    }));
    const submitText = await submit.text();
    if (!submit.ok) {
      const err = new Error(`BFL submit failed (${submit.status}): ${submitText}`);
      // 4xx (bad params, bad key, moderation) won't succeed on a resubmit
      throw submit.status >= 400 && submit.status < 500 ? new PermanentError(err.message) : err;
    }
    let id, polling_url, cost;
    try {
      ({ id, polling_url, cost } = JSON.parse(submitText));
    } catch {
      throw new PermanentError(`BFL submit returned non-JSON: ${submitText.slice(0, 200)}`);
    }
    span.setAttribute("flux.bfl_id", String(id));
    if (typeof cost === "number") span.setAttribute("flux.cost_credits", cost);
    const pollUrl = polling_url || `${BASE_URL}/v1/get_result?id=${id}`;

    const result = await withSpan("bfl.poll", {}, (pollSpan) => pollResult(pollUrl, pollSpan));

    const sampleUrl = result.result?.sample;
    if (!sampleUrl) throw new PermanentError(`No image URL in result: ${JSON.stringify(result)}`);

    // Download now — the BFL URL expires; the caller persists the bytes.
    const img = await withSpan("bfl.download", {}, () => fetchWithRetry(sampleUrl, {}, { attempts: 3 }))
      .catch((e) => { throw new PermanentError(`Image download failed: ${e.message}`); });
    if (!img.ok) throw new PermanentError(`Image download failed (${img.status})`);
    const buffer = Buffer.from(await img.arrayBuffer());
    const contentType = img.headers.get("content-type") || "image/png";
    const seed = result.result?.seed;
    // FLUX 3 returns the expanded prompt it actually used (including any boxes it added).
    const expandedPrompt = typeof result.result?.prompt === "string" ? result.result.prompt : undefined;
    span.setAttribute("output.value", JSON.stringify({ id, seed, contentType, bytes: buffer.length }));
    return { buffer, contentType, seed, id, cost, expandedPrompt };
  });
}

// Run a job with one full-job retry, for a failed submit or a generation BFL
// reports as failed. Moderation and other 4xx outcomes are permanent. So is
// losing track of an accepted job: it may have finished and been charged.
export async function generateWithRetry(model, payload) {
  try {
    return await generateOne(model, payload);
  } catch (e) {
    if (e instanceof PermanentError) throw e;
    console.warn(`Job failed (${e.message}); retrying once…`);
    return generateOne(model, payload);
  }
}
