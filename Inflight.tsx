import React, {
  useEffect,
  useRef,
  useState,
  useCallback,
  useMemo,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  CartesianGrid,
  AreaChart,
  Area,
} from "recharts";

/* ────────────────────────────────────────────────────────────────────
   INFLIGHT — continuous batching visualizer
   ──────────────────────────────────────────────────────────────────── */

const STEPS_PER_SEC = 10;
const WINDOW = 220;
const HIST_BUF = 2400;
const LAT_RECENT = 50;

const COLOR = {
  paper:      "#f9f6ef",   // warm cream background
  paperDeep:  "#f3efe3",   // section wash
  card:       "#ffffff",   // panel white
  ink:        "#0c0c0a",   // primary text
  ink2:       "#6b6963",   // secondary text
  ink3:       "#a8a49b",   // captions
  ink4:       "#cdc8bc",   // disabled / faint
  line:       "#ece8de",   // hairline
  line2:      "#dbd5c5",   // stronger hairline
  // pastels — used ONLY on moving / live elements
  sage:       "#b6d4c4",   // decode bars
  sageDeep:   "#7eb39b",   // decode chart stroke
  sageWash:   "#e6efe9",
  butter:     "#f0d8a3",   // prefill bars
  butterDeep: "#c89e4c",
  coral:      "#efb8a6",   // wasted slot / static mode
  coralDeep:  "#c47660",
  coralWash:  "#fbece6",
  sky:        "#cadcea",   // queue / info
  skyDeep:    "#6f9cba",
  rose:       "#e6c4d2",   // accent moments
} as const;

/* ─── types ─────────────────────────────────────────────────────────── */
type Mode = "continuous" | "static";

interface Params {
  arrivalRate: number;
  maxBatch: number;
  kvBudget: number;
  prefillFactor: number;
  promptMin: number;
  promptMax: number;
  decodeMin: number;
  decodeMax: number;
  mode: Mode;
  speed: number;
}

interface Request {
  id: number;
  arrivedAt: number;
  promptLen: number;
  prefillSteps: number;
  targetDecode: number;
  admittedAt: number | null;
  firstTokenAt: number | null;
  completedAt: number | null;
}

interface Slot {
  req: Request;
  phase: "prefill" | "decode";
  prefillDone: number;
  tokensDone: number;
}

interface Segment {
  slot: number;
  reqId: number;
  phase: "prefill" | "decode";
  start: number;
  end: number;
  promptLen: number;
  targetDecode: number;
  complete?: boolean;
  live?: boolean;
}

interface CompletedReq {
  id: number;
  ttft: number;
  e2e: number;
  arrivedAt: number;
  completedAt: number;
  tokens: number;
}

interface SchedEvent {
  t: number;
  kind: "admit" | "done";
  text: string;
}

interface MetricSample {
  t: number;
  tokens: number;
  util: number;
  qd: number;
}

interface LatencySample {
  t: number;
  p50: number;
  p99: number;
  ttftP50: number;
  ttftP99: number;
}

interface SimState {
  t: number;
  nextReqId: number;
  queue: Request[];
  slots: (Slot | null)[];
  history: Segment[];
  activeSegs: (Segment | null)[];
  staticActive: boolean;
  staticBatchStart: number;
  staticBatchSpan: { start: number; end: number } | null;
  metricsBuf: MetricSample[];
  latencyBuf: LatencySample[];
  completed: CompletedReq[];
  events: SchedEvent[];
  totalDecoded: number;
  totalAdmitted: number;
  totalCompleted: number;
}

/* ─── utilities ─────────────────────────────────────────────────────── */
const rand = (a: number, b: number) => Math.random() * (b - a) + a;
const randInt = (a: number, b: number) => Math.floor(rand(a, b + 1));
const poisson = (lam: number): number => {
  if (lam <= 0) return 0;
  const L = Math.exp(-lam);
  let k = 0, p = 1;
  do { k++; p *= Math.random(); } while (p > L);
  return k - 1;
};
const clamp = (x: number, a: number, b: number) => Math.max(a, Math.min(b, x));
const pad = (n: number, w = 4) => String(Math.floor(n)).padStart(w, "0");
const fmt = (n: number, d = 1) =>
  Number.isFinite(n) ? n.toFixed(d) : "—";
const fmtInt = (n: number) =>
  Number.isFinite(n) ? Math.round(n).toLocaleString() : "—";
const pctile = (arr: number[], p: number): number => {
  if (!arr.length) return 0;
  const i = clamp(Math.floor(arr.length * p), 0, arr.length - 1);
  return arr[i];
};

/* ─── simulation ────────────────────────────────────────────────────── */
const defaultParams: Params = {
  arrivalRate: 5.0,
  maxBatch: 8,
  kvBudget: 1800,
  prefillFactor: 0.08,
  promptMin: 60,
  promptMax: 320,
  decodeMin: 40,
  decodeMax: 240,
  mode: "continuous",
  speed: 1,
};

const createSim = (params: Params): SimState => ({
  t: 0,
  nextReqId: 1,
  queue: [],
  slots: Array(params.maxBatch).fill(null),
  history: [],
  activeSegs: Array(params.maxBatch).fill(null),
  staticActive: false,
  staticBatchStart: 0,
  staticBatchSpan: null,
  metricsBuf: [],
  latencyBuf: [],
  completed: [],
  events: [],
  totalDecoded: 0,
  totalAdmitted: 0,
  totalCompleted: 0,
});

const currentKV = (sim: SimState): number =>
  sim.slots.reduce<number>(
    (s, x) => (x ? s + x.req.promptLen + x.tokensDone : s),
    0
  );

const logEvent = (sim: SimState, kind: SchedEvent["kind"], text: string) => {
  sim.events.push({ t: sim.t, kind, text });
  if (sim.events.length > 60) sim.events.shift();
};

const finalize = (sim: SimState, idx: number) => {
  const slot = sim.slots[idx];
  if (!slot) return;
  slot.req.completedAt = sim.t;
  const ttft = (slot.req.firstTokenAt ?? sim.t) - slot.req.arrivedAt;
  const e2e = sim.t - slot.req.arrivedAt;
  sim.completed.push({
    id: slot.req.id,
    ttft, e2e,
    arrivedAt: slot.req.arrivedAt,
    completedAt: sim.t,
    tokens: slot.tokensDone,
  });
  sim.totalCompleted++;
  if (sim.completed.length > 400) sim.completed.shift();
  logEvent(sim, "done",
    `R${String(slot.req.id).padStart(3, "0")}  ${slot.tokensDone}tok  ${e2e}st`);
  const seg = sim.activeSegs[idx];
  if (seg) {
    seg.end = sim.t;
    seg.complete = true;
    sim.history.push(seg);
    sim.activeSegs[idx] = null;
  }
  sim.slots[idx] = null;
};

const stepOnce = (sim: SimState, params: Params): void => {
  sim.t += 1;
  const t = sim.t;

  const lam = params.arrivalRate / STEPS_PER_SEC;
  const n = poisson(lam);
  for (let i = 0; i < n; i++) {
    const prompt = randInt(params.promptMin, params.promptMax);
    sim.queue.push({
      id: sim.nextReqId++,
      arrivedAt: t,
      promptLen: prompt,
      prefillSteps: Math.max(1, Math.round(prompt * params.prefillFactor)),
      targetDecode: randInt(params.decodeMin, params.decodeMax),
      admittedAt: null,
      firstTokenAt: null,
      completedAt: null,
    });
  }

  const tryAdmit = (idx: number): boolean => {
    if (sim.slots[idx] !== null) return false;
    if (sim.queue.length === 0) return false;
    const req = sim.queue[0];
    if (currentKV(sim) + req.promptLen > params.kvBudget) return false;
    sim.queue.shift();
    req.admittedAt = t;
    sim.slots[idx] = { req, phase: "prefill", prefillDone: 0, tokensDone: 0 };
    sim.activeSegs[idx] = {
      slot: idx, reqId: req.id, phase: "prefill",
      start: t, end: t,
      promptLen: req.promptLen, targetDecode: req.targetDecode,
    };
    sim.totalAdmitted++;
    logEvent(sim, "admit", `R${String(req.id).padStart(3, "0")} → slot ${idx}`);
    return true;
  };

  if (params.mode === "continuous") {
    for (let i = 0; i < sim.slots.length; i++) {
      if (sim.slots[i] === null) tryAdmit(i);
    }
  } else {
    if (!sim.staticActive) {
      let admittedAny = false;
      for (let i = 0; i < sim.slots.length; i++) {
        if (tryAdmit(i)) admittedAny = true;
      }
      if (admittedAny) {
        sim.staticActive = true;
        sim.staticBatchStart = t;
      }
    }
  }

  let decodeTokens = 0;
  let active = 0;
  for (let i = 0; i < sim.slots.length; i++) {
    const s = sim.slots[i];
    if (!s) continue;
    active++;
    if (s.phase === "prefill") {
      s.prefillDone++;
      const seg = sim.activeSegs[i];
      if (seg) seg.end = t;
      if (s.prefillDone >= s.req.prefillSteps) {
        const cur = sim.activeSegs[i];
        if (cur) { cur.end = t; sim.history.push(cur); }
        s.req.firstTokenAt = t;
        s.phase = "decode";
        s.tokensDone = 1;
        decodeTokens++;
        sim.totalDecoded++;
        sim.activeSegs[i] = {
          slot: i, reqId: s.req.id, phase: "decode",
          start: t, end: t,
          promptLen: s.req.promptLen, targetDecode: s.req.targetDecode,
        };
        if (s.tokensDone >= s.req.targetDecode) finalize(sim, i);
      }
    } else {
      s.tokensDone++;
      decodeTokens++;
      sim.totalDecoded++;
      const seg = sim.activeSegs[i];
      if (seg) seg.end = t;
      if (s.tokensDone >= s.req.targetDecode) finalize(sim, i);
    }
  }

  if (
    params.mode === "static" &&
    sim.staticActive &&
    sim.slots.every((x) => x === null)
  ) {
    sim.staticActive = false;
    sim.staticBatchSpan = { start: sim.staticBatchStart, end: t };
  }

  const util = active / Math.max(1, params.maxBatch);
  sim.metricsBuf.push({ t, tokens: decodeTokens, util, qd: sim.queue.length });
  if (sim.metricsBuf.length > HIST_BUF) sim.metricsBuf.shift();

  const recent = sim.completed.slice(-LAT_RECENT);
  if (recent.length) {
    const e2es = recent.map((r) => r.e2e).sort((a, b) => a - b);
    const ttfts = recent.map((r) => r.ttft).sort((a, b) => a - b);
    sim.latencyBuf.push({
      t,
      p50: pctile(e2es, 0.5),
      p99: pctile(e2es, 0.99),
      ttftP50: pctile(ttfts, 0.5),
      ttftP99: pctile(ttfts, 0.99),
    });
  } else {
    sim.latencyBuf.push({ t, p50: 0, p99: 0, ttftP50: 0, ttftP99: 0 });
  }
  if (sim.latencyBuf.length > HIST_BUF) sim.latencyBuf.shift();

  const oldest = t - WINDOW - 40;
  while (sim.history.length && sim.history[0].end < oldest) sim.history.shift();
};

/* ─── primitives ────────────────────────────────────────────────────── */

interface SliderProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (v: number) => void;
  unit?: string;
  format?: (v: number) => string;
  hint?: string;
}
const Slider: React.FC<SliderProps> = ({
  label, value, min, max, step, onChange, unit, format, hint,
}) => {
  const pct = ((value - min) / (max - min)) * 100;
  return (
    <label style={{ display: "block", marginBottom: 18 }} title={hint}>
      <div style={{
        display: "flex", justifyContent: "space-between", alignItems: "baseline",
        marginBottom: 6,
      }}>
        <span style={{
          fontSize: 11, color: COLOR.ink2, letterSpacing: ".02em",
        }}>{label}</span>
        <span style={{
          fontFamily: "var(--mono)", fontSize: 13, color: COLOR.ink,
          fontVariantNumeric: "tabular-nums", fontWeight: 500,
        }}>
          {format ? format(value) : value}
          {unit && <span style={{ color: COLOR.ink3, marginLeft: 3, fontSize: 11 }}>{unit}</span>}
        </span>
      </div>
      <div style={{ position: "relative", height: 18 }}>
        <div style={{
          position: "absolute", left: 0, right: 0, top: 8,
          height: 2, background: COLOR.line, borderRadius: 2,
        }} />
        <div style={{
          position: "absolute", left: 0, top: 8,
          width: `${pct}%`, height: 2,
          background: COLOR.sageDeep, borderRadius: 2,
          transition: "width .15s ease",
        }} />
        <input
          type="range" min={min} max={max} step={step ?? 1}
          value={value}
          onChange={(e) => onChange(parseFloat(e.target.value))}
          className="ifl-range"
        />
      </div>
    </label>
  );
};

interface SegToggleProps<T extends string> {
  label: string;
  options: { value: T; label: string; tint?: string }[];
  value: T;
  onChange: (v: T) => void;
  hint?: string;
}
function SegToggle<T extends string>({
  label, options, value, onChange, hint,
}: SegToggleProps<T>) {
  return (
    <div style={{ marginBottom: 18 }} title={hint}>
      <div style={{
        fontSize: 11, color: COLOR.ink2, marginBottom: 6, letterSpacing: ".02em",
      }}>{label}</div>
      <div style={{
        display: "flex", padding: 3,
        background: COLOR.paperDeep,
        borderRadius: 12,
        border: `1px solid ${COLOR.line}`,
      }}>
        {options.map((o) => {
          const active = value === o.value;
          return (
            <button
              key={o.value}
              onClick={() => onChange(o.value)}
              style={{
                flex: 1, padding: "7px 8px",
                background: active ? (o.tint || COLOR.sage) : "transparent",
                color: COLOR.ink,
                border: "none", borderRadius: 9,
                fontFamily: "var(--sans)",
                fontSize: 12.5, fontWeight: active ? 600 : 500,
                cursor: "pointer",
                transition: "background .2s ease, font-weight .15s",
                letterSpacing: "-.005em",
              }}
            >{o.label}</button>
          );
        })}
      </div>
    </div>
  );
}

interface StatProps {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  pastel?: string;
  hint?: string;
  emphasized?: boolean;
}
const Stat: React.FC<StatProps> = ({
  label, value, sub, pastel, hint, emphasized,
}) => (
  <div title={hint} style={{
    padding: "16px 18px",
    background: COLOR.card,
    border: `1px solid ${COLOR.line}`,
    borderRadius: 14,
    position: "relative",
    boxShadow: emphasized
      ? "0 1px 2px rgba(20,18,12,0.04), 0 6px 24px rgba(20,18,12,0.05)"
      : "0 1px 1px rgba(20,18,12,0.02)",
    overflow: "hidden",
  }}>
    {pastel && (
      <div style={{
        position: "absolute", left: 0, top: 0, bottom: 0, width: 3,
        background: pastel,
      }} />
    )}
    <div style={{
      fontSize: 10.5, color: COLOR.ink2, marginBottom: 8,
      letterSpacing: ".03em", textTransform: "uppercase",
      fontWeight: 500,
    }}>{label}</div>
    <div style={{
      fontFamily: "var(--mono)", fontSize: 26, fontWeight: 500,
      color: COLOR.ink, lineHeight: 1,
      fontVariantNumeric: "tabular-nums",
      letterSpacing: "-.01em",
    }}>{value}</div>
    {sub && (
      <div style={{
        fontFamily: "var(--mono)", fontSize: 10.5, color: COLOR.ink3,
        marginTop: 7, fontVariantNumeric: "tabular-nums",
      }}>{sub}</div>
    )}
  </div>
);

interface PillButtonProps {
  children: ReactNode;
  onClick?: () => void;
  active?: boolean;
  disabled?: boolean;
  title?: string;
  variant?: "default" | "ghost" | "danger";
}
const PillButton: React.FC<PillButtonProps> = ({
  children, onClick, active, disabled, title, variant = "default",
}) => {
  const styles: Record<string, CSSProperties> = {
    default: active
      ? { background: COLOR.ink, color: COLOR.paper, border: `1px solid ${COLOR.ink}` }
      : { background: COLOR.card, color: COLOR.ink, border: `1px solid ${COLOR.line2}` },
    ghost: { background: "transparent", color: COLOR.ink2, border: `1px solid ${COLOR.line}` },
    danger: { background: COLOR.coralWash, color: COLOR.coralDeep, border: `1px solid ${COLOR.coral}` },
  };
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      style={{
        padding: "8px 16px",
        fontFamily: "var(--sans)",
        fontSize: 12.5, fontWeight: 500,
        borderRadius: 980,
        cursor: disabled ? "not-allowed" : "pointer",
        opacity: disabled ? 0.4 : 1,
        transition: "transform .15s ease, background .15s, color .15s",
        letterSpacing: "-.005em",
        ...styles[variant],
      }}
      onMouseDown={(e) => !disabled && (e.currentTarget.style.transform = "scale(0.97)")}
      onMouseUp={(e) => (e.currentTarget.style.transform = "scale(1)")}
      onMouseLeave={(e) => (e.currentTarget.style.transform = "scale(1)")}
    >{children}</button>
  );
};

const Panel: React.FC<{
  title: ReactNode;
  right?: ReactNode;
  children: ReactNode;
  pad?: number;
  flush?: boolean;
}> = ({ title, right, children, pad = 0, flush }) => (
  <section style={{
    background: COLOR.card,
    border: `1px solid ${COLOR.line}`,
    borderRadius: 18,
    boxShadow: "0 1px 2px rgba(20,18,12,0.03), 0 4px 14px rgba(20,18,12,0.04)",
    overflow: "hidden",
  }}>
    <header style={{
      display: "flex", alignItems: "center", justifyContent: "space-between",
      padding: "14px 20px",
      borderBottom: flush ? "none" : `1px solid ${COLOR.line}`,
    }}>
      <h3 style={{
        margin: 0,
        fontSize: 13, fontWeight: 500, color: COLOR.ink,
        letterSpacing: "-.005em",
      }}>{title}</h3>
      {right && (
        <div style={{
          fontFamily: "var(--mono)", fontSize: 11,
          color: COLOR.ink3, fontVariantNumeric: "tabular-nums",
        }}>{right}</div>
      )}
    </header>
    <div style={{ padding: pad }}>{children}</div>
  </section>
);

/* ─── gantt ─────────────────────────────────────────────────────────── */
interface GanttProps {
  sim: SimState;
  params: Params;
  t: number;
  windowStart: number;
}
const GanttPanel: React.FC<GanttProps> = ({ sim, params, t, windowStart }) => {
  const slotCount = params.maxBatch;
  const ROW_H = 24;
  const ROW_GAP = 4;
  const LEFT_GUTTER = 32;
  const totalH = slotCount * (ROW_H + ROW_GAP);

  const segs = useMemo<Segment[]>(() => {
    const out: Segment[] = [];
    for (const s of sim.history) {
      if (s.end >= windowStart && s.slot < slotCount) out.push(s);
    }
    for (let i = 0; i < slotCount; i++) {
      const a = sim.activeSegs[i];
      if (a) out.push({ ...a, end: t, live: true });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t, slotCount, windowStart, sim.history, sim.activeSegs]);

  const px = (step: number) => ((step - windowStart) / WINDOW) * 100;
  const finishedRecently = (seg: Segment) =>
    !!seg.complete && t - seg.end < 5;

  const staticWindows = useMemo<{ start: number; end: number; live?: boolean }[]>(
    () => {
      const out: { start: number; end: number; live?: boolean }[] = [];
      if (sim.staticBatchSpan && sim.staticBatchSpan.end >= windowStart) {
        out.push(sim.staticBatchSpan);
      }
      if (sim.staticActive) {
        out.push({ start: sim.staticBatchStart, end: t, live: true });
      }
      return out;
    },
    [t, windowStart, sim.staticActive, sim.staticBatchStart, sim.staticBatchSpan]
  );

  return (
    <div style={{ padding: "12px 20px 18px" }}>
      <div style={{ display: "flex" }}>
        {/* slot labels (left gutter) */}
        <div style={{ width: LEFT_GUTTER, flexShrink: 0 }}>
          <div style={{ height: 22 }} /> {/* spacer for axis */}
          {Array.from({ length: slotCount }, (_, i) => (
            <div key={i} style={{
              height: ROW_H,
              display: "flex", alignItems: "center",
              fontFamily: "var(--mono)", fontSize: 10.5,
              color: COLOR.ink3, marginBottom: ROW_GAP,
              fontVariantNumeric: "tabular-nums",
            }}>
              s{String(i).padStart(2, "0")}
            </div>
          ))}
        </div>

        <div style={{ flex: 1, position: "relative" }}>
          {/* time axis */}
          <div style={{
            height: 22, position: "relative",
            fontFamily: "var(--mono)", fontSize: 10, color: COLOR.ink3,
            marginBottom: 0,
          }}>
            {Array.from({ length: 6 }, (_, i) => {
              const stepAt = windowStart + (WINDOW * i) / 5;
              const sec = stepAt / STEPS_PER_SEC;
              return (
                <div key={i} style={{
                  position: "absolute", left: `${i * 20}%`,
                  transform: i === 0 ? "translateX(0)" : i === 5 ? "translateX(-100%)" : "translateX(-50%)",
                  bottom: 4,
                  fontVariantNumeric: "tabular-nums",
                }}>{sec.toFixed(1)}s</div>
              );
            })}
            <div style={{
              position: "absolute", left: 0, right: 0, bottom: 0,
              height: 1, background: COLOR.line,
            }} />
          </div>

          {/* rows + segments container */}
          <div style={{ position: "relative", height: totalH }}>
            {/* static-batch lock shading behind everything */}
            {staticWindows.map((w, i) => {
              const x0 = clamp(px(w.start), 0, 100);
              const x1 = clamp(px(w.end), 0, 100);
              return (
                <div key={`sb-${i}`} style={{
                  position: "absolute", top: 0, bottom: 0,
                  left: `${x0}%`, width: `${x1 - x0}%`,
                  background: COLOR.coralWash,
                  pointerEvents: "none",
                  borderRadius: 6,
                }} />
              );
            })}

            {/* row baselines */}
            {Array.from({ length: slotCount }, (_, i) => {
              const isWaste = params.mode === "static" &&
                sim.staticActive &&
                sim.slots[i] === null;
              return (
                <div key={i} style={{
                  position: "absolute",
                  left: 0, right: 0,
                  top: i * (ROW_H + ROW_GAP),
                  height: ROW_H,
                  background: i % 2 === 0 ? "transparent" : COLOR.paperDeep + "55",
                  borderRadius: 6,
                  overflow: "hidden",
                }}>
                  {isWaste && (
                    <div style={{
                      position: "absolute", inset: 0,
                      backgroundImage: `repeating-linear-gradient(45deg,
                        transparent 0, transparent 6px,
                        ${COLOR.coral}88 6px, ${COLOR.coral}88 7px)`,
                      animation: "iflWastePulse 2.4s ease-in-out infinite",
                      borderRadius: 6,
                    }} />
                  )}
                </div>
              );
            })}

            {/* segments */}
            {segs.map((seg, j) => {
              if (seg.slot >= slotCount) return null;
              const x0 = px(Math.max(seg.start, windowStart));
              const x1 = px(Math.min(seg.end, t));
              const w = Math.max(0.18, x1 - x0);
              const y = seg.slot * (ROW_H + ROW_GAP);
              const isPrefill = seg.phase === "prefill";
              const c = isPrefill ? COLOR.butter : COLOR.sage;
              const cDeep = isPrefill ? COLOR.butterDeep : COLOR.sageDeep;
              return (
                <div key={`${seg.reqId}-${seg.phase}-${seg.start}-${j}`} style={{
                  position: "absolute",
                  left: `${x0}%`, width: `${w}%`,
                  top: y + 3, height: ROW_H - 6,
                  background: c,
                  borderRadius: 5,
                  boxShadow: seg.live
                    ? `inset -2px 0 0 ${cDeep}`
                    : finishedRecently(seg)
                    ? `0 0 0 2px ${COLOR.sageDeep}33`
                    : "none",
                  transition: "box-shadow .35s ease",
                  overflow: "hidden",
                  fontFamily: "var(--mono)",
                  fontSize: 10,
                  color: COLOR.ink,
                  lineHeight: `${ROW_H - 6}px`,
                  paddingLeft: 6,
                  letterSpacing: ".01em",
                  whiteSpace: "nowrap",
                  fontVariantNumeric: "tabular-nums",
                  fontWeight: 500,
                }}>
                  {w > 5 ? `R${String(seg.reqId).padStart(3, "0")}` : ""}
                </div>
              );
            })}

            {/* playhead */}
            <div style={{
              position: "absolute", top: -4, bottom: -4,
              left: `${px(t)}%`,
              width: 1, background: COLOR.ink,
              opacity: 0.5,
              pointerEvents: "none",
            }} />
          </div>
        </div>
      </div>

      {/* legend */}
      <div style={{
        display: "flex", gap: 22, marginTop: 18,
        fontSize: 11, color: COLOR.ink2,
        alignItems: "center",
      }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
          <span style={{
            width: 14, height: 10, background: COLOR.butter, borderRadius: 3,
          }} />
          Prefill <span style={{ color: COLOR.ink3, marginLeft: 2 }}>(processing prompt)</span>
        </span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
          <span style={{
            width: 14, height: 10, background: COLOR.sage, borderRadius: 3,
          }} />
          Decode <span style={{ color: COLOR.ink3, marginLeft: 2 }}>(generating tokens)</span>
        </span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
          <span style={{
            width: 14, height: 10, borderRadius: 3,
            backgroundImage: `repeating-linear-gradient(45deg,
              transparent 0, transparent 3px,
              ${COLOR.coral} 3px, ${COLOR.coral} 4px)`,
          }} />
          Wasted <span style={{ color: COLOR.ink3, marginLeft: 2 }}>(slot idle mid-batch)</span>
        </span>
        <span style={{ marginLeft: "auto", color: COLOR.ink3, fontFamily: "var(--mono)", fontSize: 10.5 }}>
          window = {WINDOW / STEPS_PER_SEC}s
        </span>
      </div>
    </div>
  );
};

/* ─── events log ────────────────────────────────────────────────────── */
const EventsLog: React.FC<{ events: SchedEvent[] }> = ({ events }) => {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [events.length]);
  return (
    <div ref={ref} style={{
      maxHeight: 168, overflowY: "auto",
      padding: "10px 18px 14px",
      fontFamily: "var(--mono)", fontSize: 11, lineHeight: 1.7,
      color: COLOR.ink2,
      fontVariantNumeric: "tabular-nums",
    }}>
      {events.slice(-30).map((e, i) => (
        <div key={i} style={{
          display: "flex", gap: 12,
        }}>
          <span style={{ color: COLOR.ink3, minWidth: 50 }}>{(e.t / STEPS_PER_SEC).toFixed(1)}s</span>
          <span style={{
            minWidth: 44,
            color: e.kind === "done" ? COLOR.sageDeep : COLOR.butterDeep,
          }}>{e.kind === "done" ? "done" : "admit"}</span>
          <span>{e.text}</span>
        </div>
      ))}
      {events.length === 0 && (
        <div style={{ color: COLOR.ink3, fontStyle: "italic", fontFamily: "var(--display)" }}>
          waiting for first request…
        </div>
      )}
    </div>
  );
};

/* ─── docs section ──────────────────────────────────────────────────── */
const Doc: React.FC<{ children: ReactNode }> = ({ children }) => (
  <div style={{
    display: "grid",
    gridTemplateColumns: "180px 1fr",
    gap: 24,
    padding: "16px 0",
    borderTop: `1px solid ${COLOR.line}`,
  }}>{children}</div>
);
const DocLabel: React.FC<{ children: ReactNode }> = ({ children }) => (
  <div style={{
    fontFamily: "var(--display)",
    fontStyle: "italic", fontWeight: 400,
    fontSize: 17, color: COLOR.ink,
    lineHeight: 1.3,
  }}>{children}</div>
);
const DocBody: React.FC<{ children: ReactNode }> = ({ children }) => (
  <div style={{
    fontSize: 14, color: COLOR.ink2, lineHeight: 1.65,
    maxWidth: 640, letterSpacing: "-.003em",
  }}>{children}</div>
);

const ReadingTheDashboard: React.FC = () => (
  <Panel title={<span style={{
    fontFamily: "var(--display)", fontStyle: "italic",
    fontWeight: 400, fontSize: 18, letterSpacing: "-.01em",
  }}>Reading the dashboard</span>} flush>
    <div style={{ padding: "8px 24px 24px" }}>
      <p style={{
        margin: "0 0 8px",
        fontSize: 15, color: COLOR.ink, lineHeight: 1.6,
        maxWidth: 720, letterSpacing: "-.005em",
      }}>
        An LLM serves many users at once by processing their requests together
        through the same GPU pass. <em>How</em> it groups them matters — this
        simulation makes the difference visible.
      </p>

      <Doc>
        <DocLabel>The two modes.</DocLabel>
        <DocBody>
          <b style={{ color: COLOR.ink }}>Continuous</b> batching admits a new
          request the instant a slot frees — the GPU stays full.
          <b style={{ color: COLOR.ink }}> Static</b> batching locks the batch
          when it starts, so short sequences sit idle (the coral hatching) until
          the longest one finishes. Toggle the mode and watch throughput and tail
          latency move in opposite directions. Real serving stacks — vLLM, TGI,
          TensorRT-LLM — all use continuous.
        </DocBody>
      </Doc>

      <Doc>
        <DocLabel>The Gantt chart.</DocLabel>
        <DocBody>
          Each row is a batch <em>slot</em> — a fixed share of GPU compute. Bars
          flowing left-to-right are sequences being processed: butter for prefill
          (ingesting the prompt) and sage for decode (generating tokens, one per
          step). The thin ink line on the right is "now." When you switch to
          Static, the wash and the diagonal hatching show batch lock-time —
          slots reserved but doing no useful work.
        </DocBody>
      </Doc>

      <Doc>
        <DocLabel>Throughput &amp; GPU&nbsp;util.</DocLabel>
        <DocBody>
          Throughput is decode tokens generated per second across the whole
          batch. Utilization is the fraction of slots actively computing right
          now. In continuous mode both stay high; in static mode they collapse
          whenever the sequence lengths in a batch are uneven.
        </DocBody>
      </Doc>

      <Doc>
        <DocLabel>Latency: TTFT &amp; E2E.</DocLabel>
        <DocBody>
          <b style={{ color: COLOR.ink }}>TTFT</b> (time-to-first-token) is what
          a user feels as "the model is responding." <b style={{ color: COLOR.ink }}>E2E</b> is
          how long the whole response takes. <b style={{ color: COLOR.ink }}>p50</b> is the median;
          <b style={{ color: COLOR.ink }}> p99</b> is the unlucky 1% — your worst
          user experience. p99 is what static batching wrecks.
        </DocBody>
      </Doc>

      <Doc>
        <DocLabel>Queue &amp; KV budget.</DocLabel>
        <DocBody>
          Queue depth counts requests waiting for a slot. The KV budget caps the
          total size of all active sequences (each token in flight consumes
          KV-cache memory) — when it's full, even an open slot can't admit a new
          request. Watch the footer bar fill up.
        </DocBody>
      </Doc>

      <Doc>
        <DocLabel>The controls.</DocLabel>
        <DocBody>
          <b style={{ color: COLOR.ink }}>Arrival rate</b> sets traffic pressure.
          {" "}<b style={{ color: COLOR.ink }}>Max batch</b> is the slot count.
          {" "}<b style={{ color: COLOR.ink }}>KV budget</b> caps active KV-cache.
          {" "}<b style={{ color: COLOR.ink }}>Prefill cost</b> is how many steps
          prefill takes per prompt token. <b style={{ color: COLOR.ink }}>Prompt</b> and
          {" "}<b style={{ color: COLOR.ink }}>decode</b> ranges set the size distribution
          of incoming work.
        </DocBody>
      </Doc>

      <Doc>
        <DocLabel>Try this.</DocLabel>
        <DocBody>
          Set decode range to <code style={{ fontFamily: "var(--mono)", fontSize: 13 }}>40 → 300</code>,
          batch size 8, arrival ~5 req/s. Toggle to Static. Watch the coral hatching grow
          as short requests finish but their slots stay locked until the longest
          one is done. Flip back to Continuous and the dashboard heals.
        </DocBody>
      </Doc>
    </div>
  </Panel>
);

/* ─── main component ────────────────────────────────────────────────── */
export default function Inflight() {
  const [params, setParams] = useState<Params>(defaultParams);
  const [running, setRunning] = useState<boolean>(true);
  const [tick, setTick] = useState<number>(0);
  const simRef = useRef<SimState>(createSim(defaultParams));
  const paramsRef = useRef<Params>(params);
  const runningRef = useRef<boolean>(running);
  const accRef = useRef<number>(0);

  useEffect(() => { paramsRef.current = params; }, [params]);
  useEffect(() => { runningRef.current = running; }, [running]);

  useEffect(() => {
    const sim = simRef.current;
    const want = params.maxBatch;
    const have = sim.slots.length;
    if (want > have) {
      for (let i = have; i < want; i++) {
        sim.slots.push(null);
        sim.activeSegs.push(null);
      }
    } else if (want < have) {
      for (let i = want; i < have; i++) {
        if (sim.slots[i]) finalize(sim, i);
      }
      sim.slots.length = want;
      sim.activeSegs.length = want;
    }
  }, [params.maxBatch]);

  useEffect(() => {
    simRef.current.staticActive = false;
  }, [params.mode]);

  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    const loop = (now: number) => {
      const dt = now - last;
      last = now;
      if (runningRef.current) {
        const p = paramsRef.current;
        accRef.current += (dt * STEPS_PER_SEC * p.speed) / 1000;
        let steps = Math.floor(accRef.current);
        accRef.current -= steps;
        if (steps > 40) steps = 40;
        for (let i = 0; i < steps; i++) stepOnce(simRef.current, paramsRef.current);
      }
      setTick((x) => x + 1);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);

  const reset = useCallback(() => {
    simRef.current = createSim(paramsRef.current);
    accRef.current = 0;
    setTick((x) => x + 1);
  }, []);

  const stepOneTick = useCallback(() => {
    stepOnce(simRef.current, paramsRef.current);
    setTick((x) => x + 1);
  }, []);

  const sim = simRef.current;
  const t = sim.t;
  const windowStart = Math.max(0, t - WINDOW);

  const throughputData = useMemo(() => {
    const buckets = new Map<number, number>();
    const utilB = new Map<number, number>();
    const counts = new Map<number, number>();
    for (const m of sim.metricsBuf) {
      const sec = Math.floor(m.t / STEPS_PER_SEC);
      buckets.set(sec, (buckets.get(sec) || 0) + m.tokens);
      utilB.set(sec, (utilB.get(sec) || 0) + m.util);
      counts.set(sec, (counts.get(sec) || 0) + 1);
    }
    const data = [...buckets.entries()].map(([s, tok]) => ({
      s, tps: tok,
      util: ((utilB.get(s) || 0) / Math.max(1, counts.get(s) || 1)) * 100,
    }));
    return data.slice(-60);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick]);

  const latencyData = useMemo(() => {
    const arr = sim.latencyBuf.filter((_, i) => i % 3 === 0).slice(-200);
    return arr.map((d) => ({ t: (d.t / STEPS_PER_SEC).toFixed(1), p50: d.p50, p99: d.p99 }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick]);

  const stats = useMemo(() => {
    const recent = sim.metricsBuf.slice(-STEPS_PER_SEC * 3);
    const tokenSum = recent.reduce((s, x) => s + x.tokens, 0);
    const seconds = Math.max(0.3, recent.length / STEPS_PER_SEC);
    const tps = tokenSum / seconds;
    const utilAvg = recent.length
      ? recent.reduce((s, x) => s + x.util, 0) / recent.length : 0;
    const lat = sim.latencyBuf[sim.latencyBuf.length - 1] || {
      p50: 0, p99: 0, ttftP50: 0, ttftP99: 0,
    };
    return {
      tps, util: utilAvg * 100,
      qd: sim.queue.length,
      e2eP50: lat.p50, e2eP99: lat.p99,
      ttftP50: lat.ttftP50, ttftP99: lat.ttftP99,
      completed: sim.totalCompleted,
      activeSlots: sim.slots.filter(Boolean).length,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick]);

  const isStatic = params.mode === "static";
  const kvUsed = currentKV(sim);
  const kvPct = (kvUsed / params.kvBudget) * 100;

  const rootStyle: CSSProperties = {
    ["--sans" as any]: `-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter Tight", "Helvetica Neue", sans-serif`,
    ["--display" as any]: `"Fraunces", "New York", "Iowan Old Style", Georgia, serif`,
    ["--mono" as any]: `"SF Mono", "JetBrains Mono", "IBM Plex Mono", ui-monospace, Menlo, monospace`,
    background: COLOR.paper,
    color: COLOR.ink,
    minHeight: "100vh",
    fontFamily: "var(--sans)",
    fontFeatureSettings: '"ss01", "ss02", "cv11"',
    WebkitFontSmoothing: "antialiased",
    MozOsxFontSmoothing: "grayscale",
    letterSpacing: "-.005em",
  };

  return (
    <div style={rootStyle}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@0,9..144,400;0,9..144,500;0,9..144,600;1,9..144,400;1,9..144,500&display=swap');

        * { box-sizing: border-box; }

        @keyframes iflBlink { 0%,49%{opacity:1} 50%,100%{opacity:.25} }
        @keyframes iflWastePulse { 0%,100%{opacity:.55} 50%{opacity:.85} }
        @keyframes iflFadeUp { from{opacity:0; transform: translateY(8px)} to{opacity:1; transform:none} }

        body { background: ${COLOR.paper}; }

        .ifl-range {
          -webkit-appearance: none; appearance: none;
          position: absolute; inset: 0;
          width: 100%; height: 100%;
          background: transparent;
          outline: none; cursor: pointer;
          margin: 0;
        }
        .ifl-range::-webkit-slider-thumb {
          -webkit-appearance: none; appearance: none;
          width: 16px; height: 16px;
          background: ${COLOR.card};
          border-radius: 50%;
          border: 1.5px solid ${COLOR.sageDeep};
          box-shadow: 0 1px 3px rgba(20,18,12,0.18);
          cursor: pointer;
          transition: transform .12s ease;
        }
        .ifl-range::-webkit-slider-thumb:hover { transform: scale(1.1); }
        .ifl-range:active::-webkit-slider-thumb { transform: scale(1.18); }
        .ifl-range::-moz-range-thumb {
          width: 16px; height: 16px;
          background: ${COLOR.card};
          border-radius: 50%;
          border: 1.5px solid ${COLOR.sageDeep};
          box-shadow: 0 1px 3px rgba(20,18,12,0.18);
          cursor: pointer;
        }

        .ifl-root { animation: iflFadeUp .5s cubic-bezier(.22,.6,.36,1); }

        /* recharts axis polish */
        .recharts-cartesian-axis-tick text { font-family: var(--mono); }
      `}</style>

      <div className="ifl-root" style={{
        maxWidth: 1440,
        margin: "0 auto",
        padding: "36px 32px 48px",
      }}>
        {/* ─── header ─── */}
        <header style={{
          display: "flex", alignItems: "flex-end", justifyContent: "space-between",
          marginBottom: 28, gap: 32, flexWrap: "wrap",
        }}>
          <div>
            <div style={{
              fontFamily: "var(--display)", fontWeight: 500,
              fontSize: 44, lineHeight: 1, letterSpacing: "-.025em",
              color: COLOR.ink,
            }}>
              Inflight<span style={{
                fontStyle: "italic", color: COLOR.ink3, fontWeight: 400,
              }}>.</span>
            </div>
            <div style={{
              marginTop: 6,
              fontFamily: "var(--display)", fontStyle: "italic",
              fontWeight: 400, fontSize: 17, color: COLOR.ink2,
              letterSpacing: "-.01em",
            }}>
              A live look at how an LLM batches many users through one GPU.
            </div>
          </div>

          <div style={{
            display: "flex", gap: 22, alignItems: "center",
            paddingBottom: 4,
          }}>
            <span style={{
              display: "inline-flex", alignItems: "center", gap: 8,
              fontSize: 12, color: COLOR.ink2,
            }}>
              <span style={{
                width: 7, height: 7, borderRadius: "50%",
                background: running ? COLOR.sageDeep : COLOR.coralDeep,
                animation: running ? "iflBlink 1.6s infinite" : "none",
              }} />
              {running ? "Running" : "Paused"}
            </span>
            <span style={{
              fontFamily: "var(--mono)", fontSize: 12,
              color: COLOR.ink2, fontVariantNumeric: "tabular-nums",
            }}>
              t = <span style={{ color: COLOR.ink }}>{(t / STEPS_PER_SEC).toFixed(1)}s</span>
            </span>
            <span style={{
              fontSize: 12, color: COLOR.ink2,
              display: "inline-flex", alignItems: "center", gap: 8,
            }}>
              Mode
              <span style={{
                fontWeight: 500, color: COLOR.ink,
                background: isStatic ? COLOR.coral : COLOR.sage,
                padding: "3px 10px", borderRadius: 980,
                fontSize: 11.5, letterSpacing: "-.005em",
              }}>{isStatic ? "Static" : "Continuous"}</span>
            </span>
          </div>
        </header>

        {/* ─── main grid ─── */}
        <div style={{
          display: "grid",
          gridTemplateColumns: "minmax(260px, 300px) 1fr",
          gap: 20,
          alignItems: "start",
        }}>
          {/* CONTROLS column */}
          <div style={{
            background: COLOR.card,
            border: `1px solid ${COLOR.line}`,
            borderRadius: 18,
            boxShadow: "0 1px 2px rgba(20,18,12,0.03), 0 4px 14px rgba(20,18,12,0.04)",
            padding: 22,
          }}>
            <div style={{
              fontFamily: "var(--display)", fontStyle: "italic",
              fontWeight: 400, fontSize: 18, color: COLOR.ink,
              marginBottom: 18, letterSpacing: "-.01em",
            }}>Controls</div>

            <SegToggle<Mode>
              label="Batching mode"
              value={params.mode}
              onChange={(v) => setParams((p) => ({ ...p, mode: v }))}
              options={[
                { value: "continuous", label: "Continuous", tint: COLOR.sage },
                { value: "static", label: "Static", tint: COLOR.coral },
              ]}
              hint="Continuous keeps the GPU full. Static locks each batch until its longest sequence finishes."
            />

            <Slider
              label="Arrival rate"
              value={params.arrivalRate}
              min={0.2} max={20} step={0.1}
              onChange={(v) => setParams((p) => ({ ...p, arrivalRate: v }))}
              unit="req/s" format={(v) => fmt(v, 1)}
              hint="Poisson arrivals — average requests per second"
            />
            <Slider
              label="Max batch size"
              value={params.maxBatch}
              min={1} max={24} step={1}
              onChange={(v) => setParams((p) => ({ ...p, maxBatch: v }))}
              unit="slots"
              hint="How many sequences can run in parallel"
            />
            <Slider
              label="KV token budget"
              value={params.kvBudget}
              min={256} max={8192} step={64}
              onChange={(v) => setParams((p) => ({ ...p, kvBudget: v }))}
              unit="tok" format={(v) => fmtInt(v)}
              hint="Total KV-cache memory available — caps the sum of all active sequence lengths"
            />
            <Slider
              label="Prefill cost"
              value={params.prefillFactor}
              min={0.02} max={0.4} step={0.01}
              onChange={(v) => setParams((p) => ({ ...p, prefillFactor: v }))}
              unit="step/tok" format={(v) => fmt(v, 2)}
              hint="Steps required to prefill one prompt token"
            />

            <div style={{
              display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12,
              marginTop: 6,
              paddingTop: 18,
              borderTop: `1px dashed ${COLOR.line}`,
            }}>
              <Slider
                label="Prompt min"
                value={params.promptMin}
                min={10} max={500} step={10}
                onChange={(v) => setParams((p) => ({
                  ...p, promptMin: v,
                  promptMax: Math.max(v + 10, p.promptMax),
                }))}
                unit="tok"
              />
              <Slider
                label="Prompt max"
                value={params.promptMax}
                min={20} max={800} step={10}
                onChange={(v) => setParams((p) => ({
                  ...p, promptMax: v,
                  promptMin: Math.min(p.promptMin, v - 10),
                }))}
                unit="tok"
              />
              <Slider
                label="Decode min"
                value={params.decodeMin}
                min={5} max={400} step={5}
                onChange={(v) => setParams((p) => ({
                  ...p, decodeMin: v,
                  decodeMax: Math.max(v + 5, p.decodeMax),
                }))}
                unit="tok"
              />
              <Slider
                label="Decode max"
                value={params.decodeMax}
                min={10} max={600} step={5}
                onChange={(v) => setParams((p) => ({
                  ...p, decodeMax: v,
                  decodeMin: Math.min(p.decodeMin, v - 5),
                }))}
                unit="tok"
              />
            </div>

            <div style={{
              marginTop: 22, paddingTop: 18,
              borderTop: `1px solid ${COLOR.line}`,
            }}>
              <div style={{
                fontSize: 11, color: COLOR.ink2, marginBottom: 10,
              }}>Playback</div>
              <div style={{ display: "flex", gap: 6, marginBottom: 12, flexWrap: "wrap" }}>
                <PillButton
                  onClick={() => setRunning((r) => !r)}
                  active={running}
                  title="Pause / resume the simulation"
                >{running ? "Pause" : "Play"}</PillButton>
                <PillButton
                  onClick={stepOneTick}
                  disabled={running}
                  variant="ghost"
                  title="Advance one iteration"
                >Step</PillButton>
                <PillButton
                  onClick={reset}
                  variant="danger"
                  title="Reset the simulation"
                >Reset</PillButton>
              </div>
              <div style={{ display: "flex", gap: 4 }}>
                {[0.25, 0.5, 1, 2, 4].map((s) => (
                  <button key={s}
                    onClick={() => setParams((p) => ({ ...p, speed: s }))}
                    style={{
                      flex: 1, padding: "6px 0",
                      background: params.speed === s ? COLOR.paperDeep : "transparent",
                      color: params.speed === s ? COLOR.ink : COLOR.ink3,
                      border: `1px solid ${COLOR.line}`,
                      borderRadius: 8,
                      fontFamily: "var(--mono)", fontSize: 11,
                      fontWeight: params.speed === s ? 600 : 400,
                      cursor: "pointer",
                      transition: "background .15s, color .15s",
                    }}
                  >{s}×</button>
                ))}
              </div>
            </div>
          </div>

          {/* RIGHT column */}
          <div style={{ display: "grid", gap: 20 }}>
            {/* GANTT */}
            <Panel
              title={<>In-flight batch <span style={{
                fontFamily: "var(--display)", fontStyle: "italic",
                fontWeight: 400, color: COLOR.ink3, marginLeft: 6,
              }}>— each row is a GPU slot</span></>}
              right={`${stats.activeSlots} / ${params.maxBatch} slots active`}
              flush
            >
              <GanttPanel
                sim={sim}
                params={params}
                t={t}
                windowStart={windowStart}
              />
            </Panel>

            {/* METRICS STRIP */}
            <div style={{
              display: "grid",
              gridTemplateColumns: "repeat(6, 1fr)",
              gap: 12,
            }}>
              <Stat
                label="Throughput"
                value={fmt(stats.tps, 0)}
                sub="tokens / sec"
                pastel={COLOR.sageDeep}
                emphasized
                hint="Decode tokens produced per second across the batch"
              />
              <Stat
                label="GPU util"
                value={`${fmt(stats.util, 0)}%`}
                sub={`${stats.activeSlots} / ${params.maxBatch} slots`}
                pastel={
                  stats.util > 75 ? COLOR.sageDeep :
                  stats.util > 45 ? COLOR.butterDeep : COLOR.coralDeep
                }
                hint="Fraction of slots actually computing right now"
              />
              <Stat
                label="Queue"
                value={fmtInt(stats.qd)}
                sub="waiting"
                pastel={stats.qd > 20 ? COLOR.coralDeep : COLOR.skyDeep}
                hint="Requests that have arrived but haven't been admitted to a slot"
              />
              <Stat
                label="TTFT  p50 / p99"
                value={`${fmt(stats.ttftP50, 0)} / ${fmt(stats.ttftP99, 0)}`}
                sub="steps to first token"
                pastel={COLOR.butterDeep}
                hint="Time-to-first-token — how long a user waits before seeing any output"
              />
              <Stat
                label="E2E  p50 / p99"
                value={`${fmt(stats.e2eP50, 0)} / ${fmt(stats.e2eP99, 0)}`}
                sub="steps end-to-end"
                pastel={COLOR.skyDeep}
                hint="Whole-request latency from arrival to last token"
              />
              <Stat
                label="Completed"
                value={fmtInt(stats.completed)}
                sub={`${fmtInt(sim.totalDecoded)} tok decoded`}
                pastel={COLOR.sageDeep}
                hint="Total requests served since the last reset"
              />
            </div>

            {/* CHARTS + LOG */}
            <div style={{
              display: "grid",
              gridTemplateColumns: "1.2fr 1.2fr 1fr",
              gap: 20,
            }}>
              <Panel
                title="Throughput"
                right={<><span style={{ color: COLOR.sageDeep }}>●</span> tok/s</>}
              >
                <div style={{ height: 160, padding: "8px 8px 4px 0" }}>
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={throughputData} margin={{ top: 8, right: 8, bottom: 0, left: 4 }}>
                      <defs>
                        <linearGradient id="grad-tps" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor={COLOR.sageDeep} stopOpacity={0.35} />
                          <stop offset="100%" stopColor={COLOR.sageDeep} stopOpacity={0.0} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid stroke={COLOR.line} strokeDasharray="2 6" vertical={false} />
                      <XAxis
                        dataKey="s"
                        tick={{ fill: COLOR.ink3, fontSize: 10 }}
                        axisLine={{ stroke: COLOR.line2 }}
                        tickLine={false}
                        minTickGap={26}
                      />
                      <YAxis
                        tick={{ fill: COLOR.ink3, fontSize: 10 }}
                        axisLine={false}
                        tickLine={false}
                        width={30}
                      />
                      <Tooltip
                        contentStyle={{
                          background: COLOR.card,
                          border: `1px solid ${COLOR.line2}`,
                          borderRadius: 10,
                          boxShadow: "0 4px 16px rgba(20,18,12,0.08)",
                          fontFamily: "var(--mono)", fontSize: 11,
                          color: COLOR.ink,
                        }}
                        labelStyle={{ color: COLOR.ink3 }}
                        itemStyle={{ color: COLOR.sageDeep }}
                      />
                      <Area
                        type="monotone" dataKey="tps"
                        stroke={COLOR.sageDeep} strokeWidth={1.6}
                        fill="url(#grad-tps)"
                        isAnimationActive={false}
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              </Panel>

              <Panel
                title="Latency (E2E)"
                right={
                  <span>
                    <span style={{ color: COLOR.skyDeep }}>●</span> p50
                    <span style={{ marginLeft: 10, color: COLOR.coralDeep }}>●</span> p99
                  </span>
                }
              >
                <div style={{ height: 160, padding: "8px 8px 4px 0" }}>
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={latencyData} margin={{ top: 8, right: 8, bottom: 0, left: 4 }}>
                      <CartesianGrid stroke={COLOR.line} strokeDasharray="2 6" vertical={false} />
                      <XAxis
                        dataKey="t"
                        tick={{ fill: COLOR.ink3, fontSize: 10 }}
                        axisLine={{ stroke: COLOR.line2 }}
                        tickLine={false}
                        minTickGap={30}
                      />
                      <YAxis
                        tick={{ fill: COLOR.ink3, fontSize: 10 }}
                        axisLine={false}
                        tickLine={false}
                        width={30}
                      />
                      <Tooltip
                        contentStyle={{
                          background: COLOR.card,
                          border: `1px solid ${COLOR.line2}`,
                          borderRadius: 10,
                          boxShadow: "0 4px 16px rgba(20,18,12,0.08)",
                          fontFamily: "var(--mono)", fontSize: 11,
                          color: COLOR.ink,
                        }}
                        labelStyle={{ color: COLOR.ink3 }}
                      />
                      <Line
                        type="monotone" dataKey="p50"
                        stroke={COLOR.skyDeep} strokeWidth={1.6}
                        dot={false} isAnimationActive={false}
                      />
                      <Line
                        type="monotone" dataKey="p99"
                        stroke={COLOR.coralDeep} strokeWidth={1.6}
                        dot={false} isAnimationActive={false}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </Panel>

              <Panel
                title="Scheduler log"
                right={`${sim.events.length} events`}
                flush
              >
                <EventsLog events={sim.events} />
              </Panel>
            </div>

            {/* DOCS */}
            <ReadingTheDashboard />
          </div>
        </div>

        {/* FOOTER */}
        <footer style={{
          marginTop: 24, paddingTop: 18,
          borderTop: `1px solid ${COLOR.line}`,
          display: "flex", alignItems: "center", gap: 32, flexWrap: "wrap",
          fontSize: 11.5, color: COLOR.ink2,
        }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 10, flex: "1 1 240px" }}>
            <span style={{ color: COLOR.ink3 }}>KV</span>
            <span style={{
              flex: 1, height: 4, background: COLOR.line,
              borderRadius: 4, overflow: "hidden", position: "relative",
              maxWidth: 180,
            }}>
              <div style={{
                position: "absolute", left: 0, top: 0, bottom: 0,
                width: `${clamp(kvPct, 0, 100)}%`,
                background: kvPct > 90 ? COLOR.coralDeep :
                            kvPct > 70 ? COLOR.butterDeep : COLOR.sageDeep,
                transition: "width .25s ease",
              }} />
            </span>
            <span style={{
              fontFamily: "var(--mono)", fontVariantNumeric: "tabular-nums",
              fontSize: 11,
            }}>
              {fmtInt(kvUsed)} / {fmtInt(params.kvBudget)} ({fmt(kvPct, 0)}%)
            </span>
          </span>

          <span style={{ display: "inline-flex", gap: 18, fontFamily: "var(--mono)", fontSize: 11 }}>
            <span><span style={{ color: COLOR.ink3 }}>admitted</span> {fmtInt(sim.totalAdmitted)}</span>
            <span><span style={{ color: COLOR.ink3 }}>in-flight</span> {stats.activeSlots}</span>
            <span><span style={{ color: COLOR.ink3 }}>completed</span> {fmtInt(stats.completed)}</span>
          </span>

          <span style={{ marginLeft: "auto", color: COLOR.ink3, fontSize: 11 }}>
            <span style={{
              fontFamily: "var(--display)", fontStyle: "italic", marginRight: 4,
            }}>Inflight</span>
            — a teaching simulator for LLM serving
          </span>
        </footer>
      </div>
    </div>
  );
}
