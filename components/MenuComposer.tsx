"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import {
  Plus,
  Trash2,
  Sparkles,
  Users,
  Wallet,
  ChevronRight,
  Wine,
  Euro,
  MinusCircle,
  CheckCircle2,
  Loader2,
  PlusCircle,
  Printer,
} from "lucide-react";
import { ConfidenceBadge, deriveConfidence, type ConfidenceLabels } from "@/components/ConfidenceBadge";

type CourseType = "aperitif" | "entree" | "plat" | "fromage" | "dessert" | "other";

interface Course {
  id: string;
  type: CourseType;
  dish: string;
}

interface WineCandidate {
  wineKey: string;
  canonicalName: string;
  producerName: string;
  cuveeName: string;
  vintage: number | null;
  color: string;
  appellationName: string;
  avgRating: number | null;
  avgPriceEur: number | null;
  inventoryQty: number;
  sourceCount: number;
}

interface Pick {
  candidate: WineCandidate;
  score: number;
  breakdown: {
    total: number;
    colorMatch: number;
    inventoryBonus: number;
    ratingScore: number;
    budgetPenalty: number;
  };
  rationale: string[];
}

interface Suggestion {
  courseId: string;
  picks: Pick[];
}

interface ProposeResponse {
  suggestions: Suggestion[];
  poolSize: number;
  budgetPerGuest: number | null;
}

const COLOR_DOT: Record<string, string> = {
  red: "#A53860",
  white: "#E5B25D",
  "rosé": "#E07898",
  sparkling: "#F5D08C",
  sweet: "#EDC072",
  fortified: "#6E1F3D",
  orange: "#C99440",
};

export interface MenuLabels {
  courseTypes: Record<CourseType, string>;
  courses: string;
  budget: string;
  guests: string;
  addCourse: string;
  propose: string;
  proposing: string;
  dishPlaceholder: string;
  remove: string;
  noPicks: string;
  noPoolBottlesYet: string;
  scoreLabel: string;
  poolSize: string;
  budgetPerGuest: string;
  fromCellar: string;
  fromRegistry: string;
  consumeBtn: string;
  consumeQty: string;
  consumeConfirm: string;
  consumeCancel: string;
  consumeSuccess: string;
  selectWine: string;
  selectedWine: string;
  listTitle: string;
  listHint: string;
  bottles: string;
  totalBottles: string;
  print: string;
  wine: string;
  confidence: ConfidenceLabels;
}

function uid(): string {
  return Math.random().toString(36).slice(2, 10);
}

// Inline consume widget state keyed by wineKey
interface ConsumeState {
  mode: "idle" | "confirm" | "loading" | "done";
  qty: number;
  remainingQty: number; // local optimistic update
}

export function MenuComposer({ labels }: { labels: MenuLabels }) {
  const [courses, setCourses] = useState<Course[]>([
    { id: uid(), type: "entree", dish: "" },
    { id: uid(), type: "plat", dish: "" },
  ]);
  const [guests, setGuests] = useState(2);
  const [budget, setBudget] = useState<string>("");
  const [response, setResponse] = useState<ProposeResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Per-wine consume state (keyed by wineKey)
  const [consumeMap, setConsumeMap] = useState<Map<string, ConsumeState>>(new Map());

  function getConsumeState(wineKey: string, inventoryQty: number): ConsumeState {
    return consumeMap.get(wineKey) ?? { mode: "idle", qty: 1, remainingQty: inventoryQty };
  }

  function patchConsumeState(wineKey: string, patch: Partial<ConsumeState>, inventoryQty = 0) {
    setConsumeMap((m) => {
      const next = new Map(m);
      const cur = next.get(wineKey) ?? { mode: "idle", qty: 1, remainingQty: inventoryQty };
      next.set(wineKey, { ...cur, ...patch });
      return next;
    });
  }

  async function doConsume(wineKey: string, qty: number) {
    patchConsumeState(wineKey, { mode: "loading" });
    try {
      const r = await fetch("/api/cellar/consume-by-wine", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wineKey, qty }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        patchConsumeState(wineKey, { mode: "idle" });
        setError(String(j.error ?? r.statusText));
        return;
      }
      const remaining: number = j.remaining ?? 0;
      patchConsumeState(wineKey, { mode: "done", remainingQty: remaining });
      // Auto-reset after 3 s
      setTimeout(() => {
        patchConsumeState(wineKey, { mode: "idle", qty: 1, remainingQty: remaining });
      }, 3000);
    } catch (e) {
      patchConsumeState(wineKey, { mode: "idle" });
      setError(String(e));
    }
  }

  // Wines picked for the printable service list: `${courseId}|${wineKey}` → bottles.
  const [selection, setSelection] = useState<Map<string, number>>(new Map());

  function toggleSelected(key: string) {
    setSelection((m) => {
      const next = new Map(m);
      // Default: one 75 cl bottle pours about six glasses.
      if (!next.delete(key)) next.set(key, Math.max(1, Math.ceil(guests / 6)));
      return next;
    });
  }

  function setBottles(key: string, bottles: number) {
    setSelection((m) => new Map(m).set(key, Math.max(1, Math.min(99, bottles || 1))));
  }

  function addCourse() {
    setCourses((cs) => [...cs, { id: uid(), type: "plat", dish: "" }]);
  }
  function removeCourse(id: string) {
    setCourses((cs) => cs.filter((c) => c.id !== id));
  }
  function updateCourse(id: string, patch: Partial<Course>) {
    setCourses((cs) => cs.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  }

  async function propose() {
    setLoading(true);
    setError(null);
    setResponse(null);
    setSelection(new Map());
    try {
      const r = await fetch("/api/pairing/propose", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          courses: courses.map((c) => ({ id: c.id, type: c.type, dish: c.dish })),
          guests,
          budgetEur: budget ? Number.parseFloat(budget) : undefined,
          preferCellar: true,
        }),
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        setError(String(j.error ?? r.statusText));
        return;
      }
      setResponse(await r.json());
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }

  const listRows = (response?.suggestions ?? []).flatMap((s) => {
    const course = courses.find((c) => c.id === s.courseId);
    if (!course) return [];
    return s.picks.flatMap((p) => {
      const key = `${s.courseId}|${p.candidate.wineKey}`;
      const bottles = selection.get(key);
      return bottles === undefined ? [] : [{ key, course, wine: p.candidate, bottles }];
    });
  });
  const totalBottles = listRows.reduce((n, r) => n + r.bottles, 0);
  // Shrink the type as the list grows so it stays on one A4 page.
  // (~650pt of table height on A4, ~3.8em per two-line row.)
  const printFontPt = Math.max(6, Math.min(12, Math.floor((650 / (3.8 * Math.max(1, listRows.length))) * 2) / 2));

  return (
    <div className="space-y-8">
      {/* Composer */}
      <section className="glass-card p-6">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
          <label className="block">
            <span className="text-xs uppercase tracking-[0.06em] text-[color:var(--color-fg-subtle)] mb-1.5 flex items-center gap-1.5">
              <Users className="size-3" strokeWidth={2.5} />
              {labels.guests}
            </span>
            <input
              type="number"
              min={1}
              max={50}
              value={guests}
              onChange={(e) => setGuests(Math.max(1, Number.parseInt(e.target.value, 10) || 1))}
              className="w-full px-3 py-2 rounded-md bg-[color:var(--color-input-bg)] border border-[color:var(--color-border)] text-sm text-[color:var(--color-fg)] focus:outline-none focus:border-[color:var(--color-magenta-400)]"
            />
          </label>
          <label className="block">
            <span className="text-xs uppercase tracking-[0.06em] text-[color:var(--color-fg-subtle)] mb-1.5 flex items-center gap-1.5">
              <Wallet className="size-3" strokeWidth={2.5} />
              {labels.budget} (€)
            </span>
            <input
              type="number"
              min={0}
              step={5}
              value={budget}
              placeholder="optional"
              onChange={(e) => setBudget(e.target.value)}
              className="w-full px-3 py-2 rounded-md bg-[color:var(--color-input-bg)] border border-[color:var(--color-border)] text-sm text-[color:var(--color-fg)] placeholder:text-[color:var(--color-fg-subtle)] focus:outline-none focus:border-[color:var(--color-magenta-400)]"
            />
          </label>
          <div className="flex items-end">
            <button
              onClick={propose}
              disabled={loading || courses.length === 0}
              className="btn btn-primary text-sm w-full disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Sparkles className="size-4" strokeWidth={2.5} />
              {loading ? labels.proposing : labels.propose}
            </button>
          </div>
        </div>

        <div className="space-y-3">
          <p className="text-xs uppercase tracking-[0.06em] text-[color:var(--color-fg-subtle)]">
            {labels.courses}
          </p>
          {courses.map((c, idx) => (
            <div
              key={c.id}
              className="flex items-center gap-2 p-3 rounded-md bg-[color:var(--color-inset-bg)] border border-[color:var(--color-border)]"
            >
              <span className="font-mono text-[10px] text-[color:var(--color-fg-subtle)] w-5 shrink-0">
                {idx + 1}.
              </span>
              <select
                value={c.type}
                onChange={(e) => updateCourse(c.id, { type: e.target.value as CourseType })}
                className="px-2 py-1.5 rounded bg-[color:var(--color-input-bg)] border border-[color:var(--color-border)] text-xs text-[color:var(--color-fg)] focus:outline-none focus:border-[color:var(--color-magenta-400)] shrink-0"
              >
                {(Object.keys(labels.courseTypes) as CourseType[]).map((k) => (
                  <option key={k} value={k}>
                    {labels.courseTypes[k]}
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={c.dish}
                onChange={(e) => updateCourse(c.id, { dish: e.target.value })}
                placeholder={labels.dishPlaceholder}
                className="flex-1 px-3 py-1.5 rounded bg-[color:var(--color-input-bg)] border border-[color:var(--color-border)] text-sm text-[color:var(--color-fg)] placeholder:text-[color:var(--color-fg-subtle)] focus:outline-none focus:border-[color:var(--color-magenta-400)]"
              />
              <button
                onClick={() => removeCourse(c.id)}
                className="p-1.5 rounded text-[color:var(--color-fg-muted)] hover:text-[color:var(--color-magenta-400)] hover:bg-[color:var(--color-primary-tint)] transition shrink-0"
                title={labels.remove}
                aria-label={labels.remove}
              >
                <Trash2 className="size-3.5" strokeWidth={2.5} />
              </button>
            </div>
          ))}
          <button
            onClick={addCourse}
            className="btn btn-ghost text-xs"
          >
            <Plus className="size-3" strokeWidth={2.5} />
            {labels.addCourse}
          </button>
        </div>
      </section>

      {/* Errors */}
      {error && (
        <div className="p-3 rounded-md border border-[color:var(--color-champagne-700)] bg-[color:var(--color-primary-wash)] text-sm text-[color:var(--color-champagne-400)] font-mono">
          {error}
        </div>
      )}

      {/* Pool summary */}
      {response && (
        <section className="flex items-center gap-4 flex-wrap text-xs text-[color:var(--color-fg-muted)]">
          <span className="font-mono">
            {labels.poolSize}: <span className="text-[color:var(--color-champagne-400)]">{response.poolSize}</span>
          </span>
          {response.budgetPerGuest !== null && (
            <span className="font-mono">
              {labels.budgetPerGuest}: <span className="text-[color:var(--color-champagne-400)]">€{response.budgetPerGuest.toFixed(2)}</span>
            </span>
          )}
        </section>
      )}

      {/* Suggestions */}
      {response && (
        <section className="space-y-6">
          {response.suggestions.map((s, idx) => {
            const course = courses.find((c) => c.id === s.courseId);
            if (!course) return null;
            return (
              <div key={s.courseId}>
                <div className="flex items-baseline gap-3 mb-3">
                  <span className="font-mono text-xs text-[color:var(--color-fg-subtle)]">
                    {idx + 1}.
                  </span>
                  <h3 className="text-base font-semibold text-[color:var(--color-fg)]">
                    {labels.courseTypes[course.type]}
                  </h3>
                  {course.dish && (
                    <span className="text-sm text-[color:var(--color-champagne-400)] italic">
                      « {course.dish} »
                    </span>
                  )}
                </div>

                {s.picks.length === 0 ? (
                  <p className="glass-card p-4 text-xs text-[color:var(--color-fg-subtle)] italic">
                    {labels.noPicks}
                  </p>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    {s.picks.map((p, i) => {
                      const cs = getConsumeState(p.candidate.wineKey, p.candidate.inventoryQty);
                      const effectiveQty = cs.remainingQty;
                      const hasStock = effectiveQty > 0;
                      const selKey = `${s.courseId}|${p.candidate.wineKey}`;
                      const isSelected = selection.has(selKey);

                      return (
                        <div key={p.candidate.wineKey} className="glass-card p-4 relative flex flex-col">
                          <div className="absolute top-3 right-3">
                            <ConfidenceBadge
                              confidence={deriveConfidence(p.candidate.sourceCount)}
                              sourceCount={p.candidate.sourceCount}
                              labels={labels.confidence}
                              size="sm"
                              iconOnly
                            />
                          </div>

                          <div className="flex items-center gap-2 mb-2 pr-6">
                            <span className="font-mono text-[10px] text-[color:var(--color-fg-subtle)]">
                              #{i + 1}
                            </span>
                            <span
                              className="inline-block size-2 rounded-full shrink-0"
                              style={{ background: COLOR_DOT[p.candidate.color] ?? "#FAF7F5" }}
                              aria-label={p.candidate.color}
                            />
                            <span className="font-mono text-[10px] text-[color:var(--color-champagne-400)]">
                              {p.score.toFixed(0)} {labels.scoreLabel}
                            </span>
                          </div>

                          <p className="font-semibold text-sm text-[color:var(--color-fg)] leading-tight">
                            {p.candidate.producerName}
                          </p>
                          <p className="text-xs text-[color:var(--color-champagne-400)] mt-0.5">
                            {p.candidate.cuveeName}
                            {p.candidate.vintage && (
                              <span className="ml-1.5 font-mono text-[color:var(--color-fg-muted)]">
                                {p.candidate.vintage}
                              </span>
                            )}
                          </p>
                          <p className="text-[10px] text-[color:var(--color-fg-subtle)] mt-0.5">
                            {p.candidate.appellationName}
                          </p>

                          <div className="mt-3 flex items-center gap-3 text-[10px] font-mono flex-wrap">
                            {hasStock ? (
                              <span className="badge badge-verified text-[10px] py-0.5">
                                <Wine className="size-2.5" strokeWidth={2.5} />
                                {labels.fromCellar} ×{effectiveQty}
                              </span>
                            ) : (
                              <span className="text-[color:var(--color-fg-subtle)]">
                                {labels.fromRegistry}
                              </span>
                            )}
                            {p.candidate.avgRating !== null && (
                              <span className="text-[color:var(--color-accent)]">
                                {p.candidate.avgRating.toFixed(0)}/100
                              </span>
                            )}
                            {p.candidate.avgPriceEur !== null && (
                              <span className="flex items-center gap-0.5 text-[color:var(--color-champagne-400)] font-semibold">
                                <Euro className="size-2.5" strokeWidth={2.5} />
                                {p.candidate.avgPriceEur.toFixed(0)}
                              </span>
                            )}
                          </div>

                          <ul className="mt-3 space-y-0.5 flex-1">
                            {p.rationale.map((r, j) => (
                              <li
                                key={j}
                                className="text-[10px] text-[color:var(--color-fg-muted)] flex items-center gap-1"
                              >
                                <ChevronRight
                                  className="size-2.5 text-[color:var(--color-champagne-400)] shrink-0"
                                  strokeWidth={2.5}
                                />
                                {r}
                              </li>
                            ))}
                          </ul>

                          <button
                            type="button"
                            onClick={() => toggleSelected(selKey)}
                            aria-pressed={isSelected}
                            className={`mt-3 flex items-center gap-1.5 text-xs transition ${
                              isSelected
                                ? "text-[color:var(--color-accent)] font-semibold"
                                : "text-[color:var(--color-fg-muted)] hover:text-[color:var(--color-magenta-400)]"
                            }`}
                          >
                            {isSelected ? (
                              <CheckCircle2 className="size-3.5" strokeWidth={2.5} />
                            ) : (
                              <PlusCircle className="size-3.5" strokeWidth={2} />
                            )}
                            {isSelected ? labels.selectedWine : labels.selectWine}
                          </button>

                          {/* ── Consume widget (only for cellar wines) ─────── */}
                          {hasStock && (
                            <div className="mt-3 pt-3 border-t border-[color:var(--color-border)]">
                              {cs.mode === "idle" && (
                                <button
                                  type="button"
                                  onClick={() => patchConsumeState(p.candidate.wineKey, { mode: "confirm", qty: 1, remainingQty: effectiveQty })}
                                  className="flex items-center gap-1.5 text-[10px] text-[color:var(--color-fg-muted)] hover:text-[color:var(--color-magenta-400)] transition"
                                >
                                  <MinusCircle className="size-3.5" strokeWidth={2} />
                                  {labels.consumeBtn}
                                </button>
                              )}

                              {cs.mode === "confirm" && (
                                <div className="flex items-center gap-2 flex-wrap">
                                  <input
                                    type="number"
                                    min={1}
                                    max={effectiveQty}
                                    value={cs.qty}
                                    onChange={(e) =>
                                      patchConsumeState(p.candidate.wineKey, {
                                        qty: Math.max(1, Math.min(effectiveQty, Number.parseInt(e.target.value, 10) || 1)),
                                      })
                                    }
                                    className="w-14 px-1.5 py-0.5 rounded bg-[color:var(--color-input-bg)] border border-[color:var(--color-border)] text-xs font-mono text-[color:var(--color-fg)] focus:outline-none focus:border-[color:var(--color-magenta-400)]"
                                  />
                                  <button
                                    type="button"
                                    onClick={() => doConsume(p.candidate.wineKey, cs.qty)}
                                    className="text-[10px] px-2 py-0.5 rounded bg-[color:var(--color-magenta-700)] text-[color:var(--color-ivory-100)] hover:bg-[color:var(--color-magenta-600)] transition"
                                  >
                                    {labels.consumeConfirm}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => patchConsumeState(p.candidate.wineKey, { mode: "idle" })}
                                    className="text-[10px] text-[color:var(--color-fg-muted)] hover:text-[color:var(--color-fg)] transition"
                                  >
                                    {labels.consumeCancel}
                                  </button>
                                </div>
                              )}

                              {cs.mode === "loading" && (
                                <Loader2 className="size-3.5 animate-spin text-[color:var(--color-fg-muted)]" />
                              )}

                              {cs.mode === "done" && (
                                <span className="flex items-center gap-1.5 text-[10px] text-[color:var(--color-accent)]">
                                  <CheckCircle2 className="size-3.5" strokeWidth={2.5} />
                                  {labels.consumeSuccess}
                                  {cs.remainingQty > 0 && (
                                    <span className="text-[color:var(--color-fg-muted)] font-mono">
                                      ×{cs.remainingQty} restant{cs.remainingQty > 1 ? "s" : ""}
                                    </span>
                                  )}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </section>
      )}

      {/* Service list — the wines picked above, with bottle counts */}
      {listRows.length > 0 && (
        <section className="glass-card p-6">
          <div className="flex items-start justify-between gap-4 flex-wrap mb-4">
            <div>
              <h3 className="text-base font-semibold text-[color:var(--color-fg)]">{labels.listTitle}</h3>
              <p className="text-xs text-[color:var(--color-fg-muted)] mt-1">{labels.listHint}</p>
            </div>
            <button type="button" onClick={() => window.print()} className="btn btn-primary text-sm">
              <Printer className="size-4" strokeWidth={2.5} />
              {labels.print}
            </button>
          </div>

          <ul className="divide-y divide-[color:var(--color-border)]">
            {listRows.map((r) => (
              <li key={r.key} className="py-3 flex items-center gap-3 flex-wrap">
                <div className="flex-1 min-w-[14rem]">
                  <p className="text-[10px] uppercase tracking-[0.06em] text-[color:var(--color-fg-subtle)]">
                    {labels.courseTypes[r.course.type]}
                    {r.course.dish && <span className="normal-case tracking-normal italic"> — {r.course.dish}</span>}
                  </p>
                  <p className="text-sm font-semibold text-[color:var(--color-fg)]">
                    {r.wine.producerName}
                    {r.wine.cuveeName && <span className="font-normal"> · {r.wine.cuveeName}</span>}
                    {r.wine.vintage && <span className="ml-1.5 font-mono font-normal">{r.wine.vintage}</span>}
                  </p>
                  <p className="text-[10px] text-[color:var(--color-fg-subtle)]">
                    {r.wine.appellationName}
                    {r.wine.inventoryQty > 0 && (
                      <span
                        className={`ml-2 font-mono ${
                          r.bottles > r.wine.inventoryQty ? "text-[color:var(--color-magenta-400)] font-semibold" : ""
                        }`}
                      >
                        {labels.fromCellar} ×{r.wine.inventoryQty}
                      </span>
                    )}
                  </p>
                </div>
                <label className="flex items-center gap-2 text-xs text-[color:var(--color-fg-muted)]">
                  {labels.bottles}
                  <input
                    type="number"
                    min={1}
                    max={99}
                    value={r.bottles}
                    onChange={(e) => setBottles(r.key, Number.parseInt(e.target.value, 10))}
                    className="w-16 px-2 py-1 rounded bg-[color:var(--color-input-bg)] border border-[color:var(--color-border)] text-sm font-mono text-[color:var(--color-fg)] focus:outline-none focus:border-[color:var(--color-magenta-400)]"
                  />
                </label>
                <button
                  type="button"
                  onClick={() => toggleSelected(r.key)}
                  className="p-1.5 rounded text-[color:var(--color-fg-muted)] hover:text-[color:var(--color-magenta-400)] hover:bg-[color:var(--color-primary-tint)] transition"
                  title={labels.remove}
                  aria-label={labels.remove}
                >
                  <Trash2 className="size-3.5" strokeWidth={2.5} />
                </button>
              </li>
            ))}
          </ul>

          <p className="mt-3 text-sm text-right text-[color:var(--color-fg)]">
            {labels.totalBottles}: <span className="font-mono font-semibold">{totalBottles}</span>
          </p>
        </section>
      )}

      {/* Print-only A4 sheet (see .print-sheet in globals.css) */}
      {listRows.length > 0 &&
        createPortal(
          <div className="print-sheet" style={{ fontSize: `${printFontPt}pt` }}>
            <h1>{labels.listTitle}</h1>
            <p className="print-meta">
              {new Date().toLocaleDateString()} · {labels.guests}: {guests}
            </p>
            <table>
              <thead>
                <tr>
                  <th>{labels.courses}</th>
                  <th>{labels.wine}</th>
                  <th style={{ textAlign: "right", paddingRight: 0 }}>{labels.bottles}</th>
                </tr>
              </thead>
              <tbody>
                {listRows.map((r) => (
                  <tr key={r.key}>
                    <td style={{ width: "30%" }}>
                      {labels.courseTypes[r.course.type]}
                      {r.course.dish && <div className="print-sub">{r.course.dish}</div>}
                    </td>
                    <td>
                      <strong>{r.wine.producerName}</strong>
                      {r.wine.cuveeName && <> · {r.wine.cuveeName}</>}
                      {r.wine.vintage && <> {r.wine.vintage}</>}
                      <div className="print-sub">{r.wine.appellationName}</div>
                    </td>
                    <td className="print-qty">{r.bottles}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={2}>{labels.totalBottles}</td>
                  <td className="print-qty">{totalBottles}</td>
                </tr>
              </tfoot>
            </table>
          </div>,
          document.body,
        )}
    </div>
  );
}
