# Inflight

A live, interactive simulator of **continuous batching** (in-flight batching) for LLM inference — the scheduling trick that lets a single GPU serve many users at once without falling on its face.

Toggle between *continuous* and *static* batching and watch GPU utilization, throughput, and tail latency move in opposite directions in real time.

---

## What it shows

When a language model serves many users, requests have to share the GPU. *How* they share matters — and the difference is the gap between modern LLM serving (vLLM, TGI, TensorRT-LLM) and a naive `for-loop` over the batch.

- **Static batching** — once a batch of requests starts, no new request can join until the *entire batch* finishes. Short responses sit idle in their slots, waiting on the longest one. The GPU runs half-empty.
- **Continuous batching** — the scheduler reclaims a slot the instant its sequence finishes and admits a waiting request on the very next decode step. The GPU stays full.

The dashboard makes the waste *visible*: when you flip to Static mode, idle slots fill with diagonal coral hatching for every step they sit unused.

## What's in the dashboard

| Panel | What it tells you |
|---|---|
| **In-flight batch (Gantt)** | Each row is a batch slot. Butter bars = prefill (reading prompt). Sage bars = decode (generating tokens, one per step). Coral hatching = wasted slot-time. |
| **Throughput** | Decode tokens generated per second across the batch. |
| **GPU util** | Fraction of slots actively computing right now. |
| **Queue** | Requests that have arrived but haven't been admitted to a slot yet. |
| **TTFT p50 / p99** | Time-to-first-token — what a user feels as "the model is responding." |
| **E2E p50 / p99** | Whole-request latency. p99 is the unlucky 1% — the metric static batching wrecks. |
| **KV usage** (footer) | KV-cache memory consumed by all active sequences. When it fills, even an open slot can't admit a new request. |

## Controls

- **Mode** — Continuous vs Static
- **Arrival rate** — Poisson average, requests / second
- **Max batch size** — slot count (parallel sequences)
- **KV token budget** — total KV-cache capacity in tokens
- **Prefill cost** — steps required to prefill one prompt token
- **Prompt / decode ranges** — size distribution of incoming work
- **Playback** — pause, single-step, reset, speed multiplier

## Try this

Set decode range to `40 → 300`, batch size 8, arrival rate ~5 req/s. Toggle to **Static**. Watch the coral hatching spread as short requests finish but their slots stay locked. Flip back to **Continuous** and the dashboard heals — utilization climbs, p99 drops.

---

## Running locally

```bash
npm install
npm run dev
```

Then open <http://localhost:5173>.

Built with **React 19 + TypeScript + Vite + recharts**. The entire simulation and UI live in a single component, [`Inflight.tsx`](./Inflight.tsx).

## How the sim works

- Discrete time steps — 1 step ≈ 1 decode iteration (10 steps = 1 simulated second).
- Poisson arrivals at the configured rate.
- Each request has a hidden prompt length and target decode length, sampled uniformly from the configured ranges. The scheduler doesn't know the target in advance — same as the real world.
- Admission is gated by **both** slot count and the **KV-cache budget** (sum of `promptLen + tokensDone` across active sequences ≤ budget).
- In **continuous** mode, the moment a sequence completes its slot is freed and a waiting request is admitted on the next step.
- In **static** mode, once a batch starts no new request can join until every member is finished — slots that complete early sit idle.

## File layout

```
Inflight.tsx       — the whole thing: sim + UI in one file
src/main.tsx       — Vite entry, mounts <Inflight />
index.html         — Vite host page
package.json       — react, react-dom, recharts, vite, typescript
```

## Why "Inflight"

Continuous batching is also called *in-flight batching* — the scheduler modifies the batch *while it's flying*, rather than waiting for it to land and refueling between trips.
