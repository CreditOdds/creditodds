'use client';

import { Suspense, useState, useMemo, useEffect, useRef } from "react";
import dynamic from "next/dynamic";
import CardImage from "@/components/ui/CardImage";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ExclamationTriangleIcon,
  ScaleIcon,
  ShareIcon,
  PencilSquareIcon,
} from "@heroicons/react/24/outline";
import { useAuth } from "@/auth/AuthProvider";
import {
  Card,
  CardRecord,
  GraphData,
  Reward,
  trackCardApplyClick,
  trackReferralEvent,
  trackCardView,
  CardWireEntry,
  ApplyOutcomeBreakdown,
  CARD_PAGE_APPLY_OUTCOME_DAYS,
} from "@/lib/api";
import { getValuationDetails } from "@/lib/valuations";
import { DEFAULT_MULTI_YEAR_CYCLE, formatBenefitValue, formatRewardCapCaveat, frequencyLabel, isCreditBenefit, isPerkBenefit } from "@/lib/cardDisplayUtils";
import { NewsItem, NewsTag, tagLabels } from "@/lib/news";
import { Article } from "@/lib/articles";
import SubmitRecordModal from "@/components/forms/SubmitRecordModal";
import RateCardStars from "@/components/forms/RateCardStars";
import ApplyOutcomePrompt, { markApplyPending } from "@/components/forms/ApplyOutcomePrompt";
import CardyComparePopup from "@/components/ui/CardyComparePopup";
import { CreditCardSchema, BreadcrumbSchema } from "@/components/seo/JsonLd";
import { ErrorBoundary } from "@/components/ui/ErrorBoundary";
import { categoryLabels, CategoryIcon } from "@/lib/cardDisplayUtils";
import { cardApplyHref } from "@/lib/applyLink";
import posthog from "posthog-js";
import { V2Footer } from "@/components/landing-v2/Chrome";
import { ReplacementCards } from "@/components/ui/ReplacementCards";
import CardRecordsTable from "./CardRecordsTable";

/** Shared by the banner shortcut at the top and the rail it scrolls to. */
const REPLACEMENTS_ANCHOR = "what-to-get-instead";
import ProductChangeFlow, { ProductChangeNode } from "./ProductChangeFlow";
import SubHistoryChart, { SubChange } from "./SubHistoryChart";
import "../../landing.css";
import CommentsSection from "@/components/comments/CommentsSection";

const ScatterPlot = dynamic(() => import("@/components/charts/ScatterPlot"), {
  ssr: false,
  loading: () => (
    <div
      style={{
        height: 256,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: 13,
        color: "var(--muted)",
      }}
    >
      Loading chart…
    </div>
  ),
});

function ChartErrorFallback() {
  return (
    <div
      style={{
        height: 256,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: 13,
        color: "var(--muted)",
      }}
    >
      Unable to load chart.
    </div>
  );
}

function formatRewardValue(reward: Reward): string {
  if (reward.unit === "percent") return `${reward.value}%`;
  return `${reward.value}x`;
}

function getStableReferralIndex(cardKey: string, referralCount: number): number {
  let hash = 0;
  for (let i = 0; i < cardKey.length; i++) {
    hash = (hash * 31 + cardKey.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % referralCount;
}

const MIN_DATA_POINTS_FOR_CHARTS = 5;

// Returns 'pos' (good for the cardholder), 'neg' (worse), or null.
// `annual_fee`, `apr_min`, `apr_max` are inverted — lower is better.
function wireDirection(
  field: string,
  oldVal: string | null,
  newVal: string | null,
): "pos" | "neg" | null {
  if (oldVal === null || newVal === null) return null;
  if (field === "accepting_applications") {
    const o = oldVal === "true" || oldVal === "1";
    const n = newVal === "true" || newVal === "1";
    if (o === n) return null;
    return n ? "pos" : "neg";
  }
  const o = Number(oldVal);
  const n = Number(newVal);
  if (Number.isNaN(o) || Number.isNaN(n) || o === n) return null;
  const lowerIsBetter = field === "annual_fee" || field.startsWith("apr_");
  const wentUp = n > o;
  if (lowerIsBetter) return wentUp ? "neg" : "pos";
  return wentUp ? "pos" : "neg";
}

// Renders a reward's `expires` ISO date as "Sep 30, 2027". Parsed as UTC (append
// T00:00:00Z) so the day doesn't slip in negative-offset timezones.
function formatExpiresDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

// Formats a signup-bonus amount in its natural unit (mirrors the headline
// `bonusDisplay` logic so the rail's "highest ever" reads the same way).
function formatBonusValue(value: number, type: string): string {
  if (type === "cash") return `$${value.toLocaleString()}`;
  if (type === "free_nights")
    return `${value} night${value !== 1 ? "s" : ""}`;
  const compact =
    value >= 1000
      ? `${(value / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 })}K`
      : value.toLocaleString();
  const unit = type === "miles" ? "mi" : "pts";
  return `${compact} ${unit}`;
}

function WireChip({
  entry,
  label,
  format,
}: {
  entry: CardWireEntry | undefined;
  label: string;
  format: (val: string | null) => string;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!entry) return null;

  // timeZone: "UTC" on the date formats below keeps SSR and client output
  // identical — local-zone formatting shifts the day for visitors west of
  // UTC and breaks hydration.
  const date = new Date(entry.changed_at).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "2-digit",
    timeZone: "UTC",
  });

  const dir = wireDirection(entry.field, entry.old_value, entry.new_value);
  const dirClass = dir ? ` cj-wire-${dir}` : "";
  const oN = Number(entry.old_value);
  const nN = Number(entry.new_value);
  const arrow =
    !Number.isNaN(oN) && !Number.isNaN(nN) && nN !== oN
      ? nN > oN
        ? "▲"
        : "▼"
      : "•";

  return (
    <span className="cj-wire-chip-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`cj-wire-chip${dirClass}`}
        aria-expanded={open}
        aria-label={`${label} changed ${date}`}
        onClick={() => setOpen((o) => !o)}
      >
        {arrow} {date}
      </button>
      {open && (
        <span className="cj-wire-chip-pop" role="dialog">
          <span className="cj-wire-chip-pop-k">{label} changed</span>
          <span className="cj-wire-chip-pop-row">
            <span className="cj-wire-chip-old">{format(entry.old_value)}</span>
            <span className={`cj-wire-chip-arrow${dirClass}`}>→</span>
            <span className={`cj-wire-chip-new${dirClass}`}>{format(entry.new_value)}</span>
          </span>
          <span className="cj-wire-chip-pop-foot">{date}</span>
        </span>
      )}
    </span>
  );
}

// Below this many applicant answers (approved + denied + pending) the line is
// hidden: one or two taps say more about who answered than about the card.
const MIN_APPLY_CHECKINS = 3;

/**
 * Self-reported outcomes from the post-apply check-in prompt over the last
 * CARD_PAGE_APPLY_OUTCOME_DAYS days, shown under the Apply button. Counts
 * only, never a rate: these are anonymous one-tap answers, deliberately
 * separate from the data points behind the odds charts. "Just looking"
 * answers are left out since they are not applications. The footer link to
 * the odds section only renders when that section has charts to show.
 */
function ApplyCheckIns({
  outcomes,
  showResultsLink,
}: {
  outcomes: ApplyOutcomeBreakdown;
  showResultsLink: boolean;
}) {
  const { approved, denied, pending } = outcomes;
  const applied = approved + denied + pending;
  if (applied < MIN_APPLY_CHECKINS) return null;
  const segments = [
    { key: "approved", n: approved, label: "approved" },
    { key: "denied", n: denied, label: "denied" },
    { key: "pending", n: pending, label: "pending" },
  ] as const;
  return (
    <div className="cj-apply-checkins">
      <div className="cj-apply-checkins-k">
        {applied} {applied === 1 ? "reader" : "readers"} reported back after
        applying in the last {CARD_PAGE_APPLY_OUTCOME_DAYS} days
      </div>
      <div className="cj-apply-checkins-bar" aria-hidden="true">
        {segments.map((s) =>
          s.n > 0 ? (
            <span
              key={s.key}
              className={`cj-apply-checkins-seg is-${s.key}`}
              style={{ flexGrow: s.n }}
            />
          ) : null,
        )}
      </div>
      <ul className="cj-apply-checkins-legend">
        {segments.map((s) => (
          <li key={s.key} className={`is-${s.key}`}>
            <span className="cj-apply-checkins-dot" aria-hidden="true" />
            <strong>{s.n}</strong> {s.label}
          </li>
        ))}
      </ul>
      {showResultsLink && (
        // Plain anchor, same reasoning as the pulled-card jump: the native
        // hash jump honours scroll-margin-top and works without JS.
        <a href="#odds" className="cj-apply-checkins-link">
          See full approval results below
          <span aria-hidden="true"> ↓</span>
        </a>
      )}
    </div>
  );
}

interface CardClientProps {
  card: Card;
  graphData: GraphData[];
  records: CardRecord[];
  news: NewsItem[];
  articles: Article[];
  ratings: { count: number; average: number | null };
  similarCards?: Card[];
  wire?: CardWireEntry[];
  frequentlyComparedCards?: Card[];
  bestRankings?: Array<{ rank: number; title: string; slug: string }>;
  productChanges?: {
    inbound: ProductChangeNode[];
    outbound: ProductChangeNode[];
    inboundTotal: number;
    outboundTotal: number;
    walletTotal: number;
    redditTotal: number;
  };
  applyOutcomes?: ApplyOutcomeBreakdown;
}

// Isolated so useSearchParams doesn't bail the whole CardClient out of static
// generation. Without this split, the page's prerendered HTML drops the h1 and
// body content (the bug surfaced by the 2026-05 Bing audit).
function SubmitParamWatcher({ slug, onTrigger }: { slug: string; onTrigger: () => void }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { authState } = useAuth();
  useEffect(() => {
    if (searchParams.get("submit") === "true" && authState.isAuthenticated) {
      const id = window.setTimeout(onTrigger, 0);
      router.replace(`/card/${slug}`, { scroll: false });
      return () => window.clearTimeout(id);
    }
  }, [searchParams, authState.isAuthenticated, slug, router, onTrigger]);
  return null;
}

export default function CardClient({
  card,
  graphData,
  records,
  news,
  articles,
  ratings,
  similarCards = [],
  wire = [],
  frequentlyComparedCards = [],
  bestRankings = [],
  productChanges,
  applyOutcomes,
}: CardClientProps) {
  // "What to get instead" is rendered at the bottom of the page but advertised
  // in the pulled-card banner at the top, so both need the same id and the same
  // answer to "does this card have replacements at all".
  const replacementCards = card.replacement_cards_info ?? [];
  const hasReplacements =
    card.accepting_applications === false && replacementCards.length > 0;

  // ---------- State + chrome ----------
  const [showModal, setShowModal] = useState(false);
  // Approved/Denied prefill when the modal is opened from the post-apply
  // check-in prompt; undefined when opened from the regular buttons.
  const [recordInitialResult, setRecordInitialResult] = useState<boolean | undefined>(undefined);
  const [showShareMenu, setShowShareMenu] = useState(false);
  const [copiedShareLink, setCopiedShareLink] = useState(false);
  const [activeChart, setActiveChart] = useState<"score" | "history" | "limit">("score");
  const [oddsView, setOddsView] = useState<"charts" | "data">("charts");
  const shareMenuRef = useRef<HTMLDivElement | null>(null);
  const { authState } = useAuth();
  const router = useRouter();

  const cardUrl = `https://creditodds.com/card/${card.slug}`;
  const shareTitle = `${card.card_name} on CreditOdds`;
  const encodedShareTitle = encodeURIComponent(shareTitle);
  const encodedCardUrl = encodeURIComponent(cardUrl);

  useEffect(() => {
    if (!showShareMenu) return;
    const handler = (e: MouseEvent) => {
      if (
        shareMenuRef.current &&
        !shareMenuRef.current.contains(e.target as Node)
      ) {
        setShowShareMenu(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [showShareMenu]);

  const handleCopyShareLink = async () => {
    try {
      await navigator.clipboard.writeText(cardUrl);
      setCopiedShareLink(true);
      setTimeout(() => setCopiedShareLink(false), 2000);
    } catch {
      // ignore
    }
  };

  // ---------- Tracking + referrals ----------
  const selectedReferral = useMemo(() => {
    if (card.referrals && card.referrals.length > 0) {
      const idx = getStableReferralIndex(
        `${card.card_id}:${card.slug}`,
        card.referrals.length,
      );
      return card.referrals[idx];
    }
    return null;
  }, [card.card_id, card.referrals, card.slug]);

  const randomReferralUrl = selectedReferral?.referral_link ?? null;

  const viewTracked = useRef(false);
  useEffect(() => {
    if (card.card_id && !viewTracked.current) {
      viewTracked.current = true;
      trackCardView(Number(card.card_id)).catch(() => {});
    }
  }, [card.card_id]);

  const impressionTracked = useRef(false);
  useEffect(() => {
    if (selectedReferral && !impressionTracked.current) {
      impressionTracked.current = true;
      trackReferralEvent(selectedReferral.referral_id, "impression").catch(
        () => {},
      );
    }
  }, [selectedReferral]);

  const handleCardApplyClick = (clickSource: "direct" | "referral") => {
    const cardId = Number(card.card_id);
    if (Number.isInteger(cardId) && cardId > 0) {
      trackCardApplyClick(cardId, clickSource).catch(() => {});
      markApplyPending(cardId);
    }
    posthog.capture("card_applied", {
      card_name: card.card_name,
      card_slug: card.slug,
      bank: card.bank,
      click_source: clickSource,
      affiliate: clickSource === "direct" && Boolean(card.affiliate_link),
      annual_fee: card.annual_fee,
    });
  };

  const handleReferralClick = () => {
    if (selectedReferral) {
      trackReferralEvent(selectedReferral.referral_id, "click").catch(
        () => {},
      );
    }
    handleCardApplyClick("referral");
  };

  const handleSubmitSuccess = () => router.refresh();

  const applyHref = cardApplyHref(card);

  // The odds section shows charts only past this bar; below it there is
  // nothing for the check-ins link under the Apply button to point at.
  const hasOddsCharts =
    (card.total_records || 0) >= MIN_DATA_POINTS_FOR_CHARTS &&
    (card.approved_count || 0) > 0;

  // ---------- Computed ----------
  const chartOne = graphData[0] || [];
  const chartTwo = graphData[1] || [];
  const chartThree = graphData[2] || [];
  const hasChartOne = chartOne.some(
    (s) => Array.isArray(s) && s.length > 0,
  );
  const hasChartTwo = chartTwo.some(
    (s) => Array.isArray(s) && s.length > 0,
  );
  const hasChartThree = chartThree.some(
    (s) => Array.isArray(s) && s.length > 0,
  );

  // The graphs endpoint returns bare [x, y] pairs; match rejected points back
  // to the raw records by coordinates to surface reason_denied in the tooltip.
  const withDenialReasons = (
    data: [number, number][],
    x: (r: CardRecord) => number | null,
    y: (r: CardRecord) => number | null,
  ) =>
    data.map(([px, py]) => {
      const match = records.find(
        (r) => r.result === 0 && r.reason_denied && x(r) === px && y(r) === py,
      );
      return match
        ? { x: px, y: py, note: match.reason_denied as string }
        : ([px, py] as [number, number]);
    });

  const sortedRewards = useMemo<Reward[]>(
    () => (card.rewards ? [...card.rewards].sort((a, b) => b.value - a.value) : []),
    [card.rewards],
  );

  const creditBenefits = (card.benefits || []).filter(isCreditBenefit);
  // Zero-value benefits are real perks (lounge access, status tiers, free
  // checked bags), not missing data. Uses the shared isPerkBenefit so this
  // bucket cannot drift from the credits bucket: it treats a missing value as
  // 0, which is what keeps a stale CDN payload's value-less benefit from
  // landing in neither list. Perks carry no dollar amount, so they render as
  // their own list instead of a row in the credits table.
  const perkBenefits = (card.benefits || []).filter(isPerkBenefit);
  // Mirrors amortizedAnnualValue() but supports unit filtering so we can
  // roll up USD / points / miles totals separately. Convention: `value` is
  // the annual total; `frequency` is just a display hint (monthly/quarterly
  // /semi_annual all return value as-is). Only multi_year amortizes by
  // dividing across `frequency_years`.
  const sumByUnit = (unit: 'usd' | 'points' | 'miles') =>
    creditBenefits.reduce((sum, b) => {
      const isUsd = !b.value_unit || b.value_unit === 'usd';
      const matches = unit === 'usd' ? isUsd : b.value_unit === unit;
      if (!matches) return sum;
      switch (b.frequency) {
        case 'monthly':
        case 'quarterly':
        case 'semi_annual':
        case 'annual':
          return sum + b.value;
        case 'multi_year': {
          const years = b.frequency_years || DEFAULT_MULTI_YEAR_CYCLE;
          return sum + Math.round(b.value / years);
        }
        // ongoing / per_purchase / per_flight / one_time / etc. — usage
        // frequency unknown, can't roll up annually.
        default: return sum;
      }
    }, 0);
  const totalCredits = sumByUnit('usd');
  const totalPoints = sumByUnit('points');
  const totalMiles = sumByUnit('miles');
  // Headline credits value, preferring USD when present, otherwise the dominant
  // non-USD unit. Returns null when there's nothing to show.
  const headlineCredits =
    totalCredits > 0
      ? `$${totalCredits.toLocaleString()}`
      : totalPoints > 0
        ? `${totalPoints.toLocaleString()} points`
        : totalMiles > 0
          ? `${totalMiles.toLocaleString()} miles`
          : null;

  const tagline = useMemo(() => {
    const parts: string[] = [];
    const sb = card.signup_bonus;
    if (sb) {
      if (sb.type === "cash") parts.push(`$${sb.value.toLocaleString()} welcome bonus`);
      else if (sb.type === "free_nights")
        parts.push(`${sb.value} free night${sb.value !== 1 ? "s" : ""}`);
      else parts.push(`${sb.value.toLocaleString()} ${sb.type} welcome`);
    }
    const top = sortedRewards[0];
    if (top) {
      const lbl = categoryLabels[top.category] || top.category;
      parts.push(`${formatRewardValue(top)} on ${lbl.toLowerCase()}`);
    }
    if (card.annual_fee !== undefined) {
      parts.push(card.annual_fee === 0 ? "$0 annual fee" : `$${card.annual_fee.toLocaleString()}/yr`);
    }
    return parts.join(" · ");
  }, [card, sortedRewards]);

  // Headline: split on last space so the closing word can take the accent color.
  // Plain computation (cheap string split) — was a useMemo the React Compiler
  // couldn't preserve.
  const headlineWords = card.card_name.trim().split(/\s+/);
  const headlineMain = headlineWords.length < 2 ? "" : headlineWords.slice(0, -1).join(" ");
  const headlineAccent =
    headlineWords.length < 2 ? card.card_name : headlineWords[headlineWords.length - 1];

  const bonusDisplay = useMemo(() => {
    const sb = card.signup_bonus;
    if (!sb) return null;
    let value: string;
    if (sb.type === "cash") value = `$${sb.value.toLocaleString()}`;
    else if (sb.type === "free_nights")
      value = `${sb.value} night${sb.value !== 1 ? "s" : ""}`;
    else {
      const compact =
        sb.value >= 1000
          ? `${(sb.value / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 })}K`
          : sb.value.toLocaleString();
      const unit = sb.type === "miles" ? "mi" : "pts";
      value = `${compact} ${unit}`;
    }
    const cpp =
      sb.type !== "cash" && sb.type !== "free_nights"
        ? getValuationDetails(card.card_name)?.cpp ?? null
        : null;
    const cashEquiv =
      cpp && typeof sb.value === "number"
        ? Math.round((sb.value * cpp) / 100)
        : null;
    const subParts: string[] = [];
    if (sb.spend_requirement != null && sb.timeframe_months != null) {
      subParts.push(`After $${sb.spend_requirement.toLocaleString()} in ${sb.timeframe_months} mo`);
    }
    if (cashEquiv) subParts.push(`≈ $${cashEquiv.toLocaleString()}`);
    const sub = subParts.join(" · ");
    return { value, sub };
  }, [card.card_name, card.signup_bonus]);

  const ourTake = card.our_take?.trim() || null;

  const creditLength = (() => {
    const v = card.approved_median_length_credit;
    if (v === undefined || v === null) return null;
    const n = typeof v === "string" ? parseFloat(v) : v;
    if (Number.isNaN(n)) return String(v);
    return `${n} yr${n === 1 ? "" : "s"}`;
  })();

  // Bottom tape is news-only — wire diffs live in the right rail.
  const newsEntries = useMemo(
    () =>
      [...news]
        .sort(
          (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime(),
        )
        .slice(0, 12),
    [news],
  );

  // A card with no logged product changes has nothing to draw, so the whole
  // section stays out of the page rather than rendering an empty diagram.
  const hasProductChanges =
    (productChanges?.inbound.length ?? 0) + (productChanges?.outbound.length ?? 0) > 0;

  const hasDetails =
    Boolean(card.apr) || typeof card.foreign_transaction_fee === "boolean";

  // Section numbers are derived from what actually renders, not hardcoded.
  // Four of the seven sections are conditional, so fixed numbers would leave a
  // visible gap ("04 · approval odds" followed by "06 · news") on any card
  // missing one — which, for product changes, is most of them today.
  const sectionNumbers = useMemo(() => {
    const visible = [
      "overview",
      "earn",
      ...(hasDetails ? ["details"] : []),
      "odds",
      ...(hasProductChanges ? ["changes"] : []),
      ...(news.length > 0 ? ["wire"] : []),
      ...(articles.length > 0 ? ["reading"] : []),
      "comments",
    ];
    return Object.fromEntries(
      visible.map((id, i) => [id, String(i + 1).padStart(2, "0")]),
    ) as Record<string, string>;
  }, [hasDetails, hasProductChanges, news.length, articles.length]);

  // Non-SUB wire entries for the right-rail list, newest first. Signup-bonus
  // changes render as the step chart above the list instead.
  const wireEntries = useMemo(
    () =>
      wire
        .filter((w) => w.field !== "signup_bonus_value")
        .sort(
          (a, b) =>
            new Date(b.changed_at).getTime() -
            new Date(a.changed_at).getTime(),
        )
        .slice(0, 8),
    [wire],
  );

  // Highest signup bonus ever seen — scans every wire diff's old/new value
  // plus the current offer, so the rail can flag the all-time high (OP ask
  // on Reddit: "what the best offer for a particular card has been").
  const highestSub = useMemo(() => {
    const sb = card.signup_bonus;
    if (!sb || typeof sb.value !== "number" || sb.value <= 0) return null;

    // Only compare bonuses in the current unit. New wire rows carry their unit;
    // legacy rows (written before the column existed) don't, so fall back to a
    // magnitude check — a past points offer on a now-free-nights card (e.g.
    // Marriott Boundless: 125,000 pts vs 5 nights) is orders of magnitude off.
    const inBand = (n: number) =>
      n > 0 && n <= sb.value * 1000 && n >= sb.value / 1000;
    const sameUnit = (w: CardWireEntry, n: number) =>
      w.unit ? w.unit === sb.type : inBand(n);

    let max = sb.value;
    for (const w of wire) {
      if (w.field !== "signup_bonus_value") continue;
      for (const v of [w.old_value, w.new_value]) {
        const n = v === null ? NaN : Number(v);
        if (!Number.isNaN(n) && sameUnit(w, n) && n > max) max = n;
      }
    }

    // Most recent date the bonus was observed at that high — either when it
    // climbed to it (new_value) or last dropped away from it (old_value).
    let asOfTs: number | null = null;
    for (const w of wire) {
      if (w.field !== "signup_bonus_value") continue;
      const o = w.old_value === null ? NaN : Number(w.old_value);
      const n = w.new_value === null ? NaN : Number(w.new_value);
      if ((o === max && sameUnit(w, o)) || (n === max && sameUnit(w, n))) {
        const ts = new Date(w.changed_at).getTime();
        if (asOfTs === null || ts > asOfTs) asOfTs = ts;
      }
    }

    return {
      label: formatBonusValue(max, sb.type),
      isCurrent: max <= sb.value,
      asOf:
        asOfTs === null
          ? null
          : new Date(asOfTs).toLocaleDateString("en-US", {
              month: "short",
              year: "numeric",
              timeZone: "UTC",
            }),
    };
  }, [card.signup_bonus, wire]);

  // Signup-bonus changes in the current unit, oldest first, for the rail
  // chart. Same unit rule as highestSub: legacy rows without a unit fall back
  // to a magnitude check against the current offer.
  const subChanges = useMemo((): SubChange[] => {
    const sb = card.signup_bonus;
    if (!sb || typeof sb.value !== "number" || sb.value <= 0) return [];
    const inBand = (n: number) =>
      n > 0 && n <= sb.value * 1000 && n >= sb.value / 1000;
    return wire
      .filter((w) => w.field === "signup_bonus_value")
      .map((w) => ({
        id: w.id,
        t: new Date(w.changed_at).getTime(),
        from: Number(w.old_value),
        to: Number(w.new_value),
        unit: w.unit,
      }))
      .filter((c) =>
        c.unit ? c.unit === sb.type : inBand(c.from) && inBand(c.to),
      )
      .filter((c) => !Number.isNaN(c.t) && c.from !== c.to)
      .sort((a, b) => a.t - b.t)
      .map(({ id, t, from, to }) => ({ id, t, from, to }));
  }, [card.signup_bonus, wire]);

  const fieldLabel: Record<string, string> = {
    annual_fee: "Annual fee",
    signup_bonus_value: "Signup bonus",
    apr_min: "APR min",
    apr_max: "APR max",
  };
  const formatWireValue = (val: string | null, field: string) => {
    if (val === null) return "N/A";
    // Booleans arrive from the DB as "1"/"0"; render them as true/false so the
    // rail reads as a value change rather than an unlabeled number.
    if (field === "accepting_applications") {
      if (val === "1" || val === "true") return "true";
      if (val === "0" || val === "false") return "false";
      return val;
    }
    if (field === "annual_fee") return `$${Number(val).toLocaleString()}`;
    if (field === "signup_bonus_value") return Number(val).toLocaleString();
    if (field.startsWith("apr_")) return `${val}%`;
    return val;
  };

  // Latest wire entry per field — drives inline change chips on the readoff
  // values. Only the most recent diff per field is surfaced inline; the full
  // history still lives in section 04.
  const latestWireByField = useMemo(() => {
    const map: Record<string, CardWireEntry> = {};
    for (const w of wire) {
      const prev = map[w.field];
      if (!prev || new Date(w.changed_at) > new Date(prev.changed_at)) {
        map[w.field] = w;
      }
    }
    return map;
  }, [wire]);

  // ---------- Render ----------
  const applyBlock = (
    <div className="cj-apply">
      <div className="cj-apply-k">
        {bonusDisplay ? "Welcome bonus" : "Apply now"}
      </div>
      {bonusDisplay && (
        <>
          <div className="cj-apply-v">{bonusDisplay.value}</div>
          <div className="cj-apply-sub">{bonusDisplay.sub}</div>
        </>
      )}
      {card.signup_bonus?.note && (
        <div className="cj-apply-note">{card.signup_bonus.note}</div>
      )}
      {card.accepting_applications ? (
        <>
          {applyHref && (
            <a
              href={applyHref}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => handleCardApplyClick("direct")}
              className="cj-apply-btn"
            >
              Apply now
            </a>
          )}
          {randomReferralUrl && (
            <a
              href={randomReferralUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={handleReferralClick}
              className="cj-apply-btn-outline cj-apply-btn-referral"
            >
              <span className="cj-apply-btn-referral-label">
                Apply with referral
              </span>
              {card.referral_bonus && (
                <span className="cj-apply-btn-referral-bonus">
                  {card.referral_bonus}
                </span>
              )}
            </a>
          )}
          {!applyHref && !randomReferralUrl && (
            <div className="cj-apply-closed">
              Apply link not available yet
            </div>
          )}
          {(applyHref || randomReferralUrl) && applyOutcomes && (
            <ApplyCheckIns
              outcomes={applyOutcomes}
              showResultsLink={hasOddsCharts}
            />
          )}
        </>
      ) : (
        <div className="cj-apply-closed">
          Not accepting applications
        </div>
      )}
    </div>
  );

  return (
    <div className="landing-v2 card-journal">
      <Suspense fallback={null}>
        <SubmitParamWatcher slug={card.slug} onTrigger={() => setShowModal(true)} />
      </Suspense>
      <CreditCardSchema card={card} ratings={ratings} />
      <BreadcrumbSchema
        items={[
          { name: "Home", url: "https://creditodds.com" },
          {
            name: card.bank,
            url: `https://creditodds.com/bank/${encodeURIComponent(card.bank)}`,
          },
          {
            name: card.card_name,
            url: `https://creditodds.com/card/${card.slug}`,
          },
        ]}
      />

      {/* Terminal bar */}
      <div className="cj-terminal">
        <nav className="cj-crumbs" aria-label="Breadcrumb">
          <Link href="/explore" className="cj-crumb">Cards</Link>
          <span className="cj-sep">/</span>
          <Link
            href={`/bank/${encodeURIComponent(card.bank)}`}
            className="cj-crumb"
          >
            {card.bank}
          </Link>
          <span className="cj-sep">/</span>
          <span className="cj-crumb cj-crumb-current" aria-current="page">
            {card.card_name}
          </span>
        </nav>
        <span className="cj-spacer" />
        <div className="cj-term-actions">
        <span>
          <span
            className={`cj-status-dot${card.accepting_applications === false ? " cj-status-off" : ""}`}
          />
          {card.accepting_applications === false ? "closed" : "live"}
        </span>
        <div className="cj-term-share" ref={shareMenuRef}>
          <button
            type="button"
            className="cj-term-link"
            onClick={() => setShowShareMenu((p) => !p)}
            aria-expanded={showShareMenu}
          >
            <ShareIcon className="cj-term-icon" />
            share
          </button>
          {showShareMenu && (
            <div className="cj-share-menu">
              <a
                href={`https://twitter.com/intent/tweet?text=${encodedShareTitle}&url=${encodedCardUrl}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                Share on X
              </a>
              <a
                href={`https://www.facebook.com/sharer/sharer.php?u=${encodedCardUrl}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                Share on Facebook
              </a>
              <a
                href={`https://www.linkedin.com/sharing/share-offsite/?url=${encodedCardUrl}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                Share on LinkedIn
              </a>
              <a
                href={`https://www.reddit.com/submit?url=${encodedCardUrl}&title=${encodedShareTitle}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                Share on Reddit
              </a>
              <button type="button" onClick={handleCopyShareLink}>
                {copiedShareLink ? "Copied" : "Copy link"}
              </button>
            </div>
          )}
        </div>
        {card.slug && (
          <>
            <a
              href={`https://github.com/CreditOdds/creditodds/edit/main/data/cards/${card.slug}.yaml`}
              target="_blank"
              rel="noopener noreferrer"
              className="cj-term-link"
            >
              <PencilSquareIcon className="cj-term-icon" />
              edit
            </a>
            <a
              href={`https://github.com/CreditOdds/creditodds/issues/new?${new URLSearchParams({
                title: `Card data issue: ${card.card_name}`,
                labels: 'card-data',
                body: [
                  `**Card:** ${card.card_name}`,
                  `**Page:** https://creditodds.com/card/${card.slug}`,
                  `**Source:** https://github.com/CreditOdds/creditodds/blob/main/data/cards/${card.slug}.yaml`,
                  '',
                  '### What\'s wrong?',
                  '<!-- e.g. wrong reward rate, missing benefit, outdated annual fee, incorrect credit frequency -->',
                  '',
                  '### What should it say?',
                  '<!-- the correct value, ideally with a link to the issuer\'s page -->',
                  '',
                  '### Source / proof',
                  '<!-- link to the issuer page or screenshot showing the correct info -->',
                ].join('\n'),
              }).toString()}`}
              target="_blank"
              rel="noopener noreferrer"
              className="cj-term-link"
              title="Report an issue with this card's data"
            >
              <ExclamationTriangleIcon className="cj-term-icon" />
              report issue
            </a>
          </>
        )}
        </div>
      </div>

      {/* Pulled-card banner — discontinued outright, or still around but
          closed to new applicants. Both use the same warn styling: the
          discontinued one used to be ink-on-white, which blended into the
          ink-colored breadcrumb bar directly above it. */}
      {(card.active === false || card.accepting_applications === false) && (
        <div
          style={{
            padding: "10px 24px",
            background: "var(--warn-2)",
            color: "var(--warn)",
            fontSize: 13,
            fontWeight: 500,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
          }}
        >
          <span style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
            <ExclamationTriangleIcon style={{ height: 16, width: 16, flexShrink: 0 }} />
            {card.active === false
              ? "This card has been discontinued and is no longer offered."
              : "This card is no longer accepting applications."}
          </span>

          {/* Shortcut to the rail at the bottom of the page. The banner raises
              the question and the answer is 3,000px away, so this carries the
              reader there. Rendered only when that section actually exists. */}
          {/* Plain anchor, no JS scroll handler: scrollIntoView with behavior
              "smooth" silently no-ops in some engines (verified here: "auto"
              scrolls, "smooth" leaves scrollY at 0), and the native jump
              already honours the rail's scroll-margin-top. It also works
              without JS and leaves a shareable hash. */}
          {hasReplacements && (
            <a href={`#${REPLACEMENTS_ANCHOR}`} className="cj-pulled-jump">
              <span className="cj-pulled-jump-thumbs" aria-hidden="true">
                {replacementCards.slice(0, 3).map((rc) => (
                  <span className="cj-pulled-jump-thumb" key={rc.slug}>
                    <CardImage
                      cardImageLink={rc.image}
                      alt={rc.name}
                      fill
                      sizes="34px"
                      style={{ objectFit: "contain" }}
                    />
                  </span>
                ))}
              </span>
              What to get instead
            </a>
          )}
        </div>
      )}

      <div className="cj-layout">
        {/* Left ToC */}
        <aside className="cj-toc">
          <div className="cj-toc-heading">Contents</div>
          <a href="#overview" className="cj-toc-link">
            <span className="cj-toc-num">{sectionNumbers.overview}</span>Overview
          </a>
          <a href="#earn" className="cj-toc-link">
            <span className="cj-toc-num">{sectionNumbers.earn}</span>Earn &amp; credits
          </a>
          {hasDetails && (
            <a href="#details" className="cj-toc-link">
              <span className="cj-toc-num">{sectionNumbers.details}</span>Card details
            </a>
          )}
          <a href="#odds" className="cj-toc-link">
            <span className="cj-toc-num">{sectionNumbers.odds}</span>Approval odds
          </a>
          {hasProductChanges && (
            <a href="#changes" className="cj-toc-link">
              <span className="cj-toc-num">{sectionNumbers.changes}</span>Product changes
            </a>
          )}
          {newsEntries.length > 0 && (
            <a href="#wire" className="cj-toc-link">
              <span className="cj-toc-num">{sectionNumbers.wire}</span>News
            </a>
          )}
          {articles.length > 0 && (
            <a href="#reading" className="cj-toc-link">
              <span className="cj-toc-num">{sectionNumbers.reading}</span>Reading
            </a>
          )}
          <a href="#comments" className="cj-toc-link">
            <span className="cj-toc-num">{sectionNumbers.comments}</span>Comments
          </a>
        </aside>

        {/* Main */}
        <main className="cj-main">
          {/* Overview */}
          <section id="overview" className="cj-section">
            <div className="cj-section-num">{sectionNumbers.overview} · overview</div>
            <div className="cj-overview-grid">
              <div>
                <h1 className="cj-section-h1">
                  {headlineMain}
                  {headlineMain && " "}
                  <em className="cj-section-accent">{headlineAccent}</em>
                </h1>
                <div className="cj-issuer">
                  <span>
                    by{" "}
                    <Link
                      href={`/bank/${encodeURIComponent(card.bank)}`}
                      className="cj-issuer-link"
                    >
                      {card.bank}
                    </Link>
                  </span>
                  {card.reward_type && (
                    <span
                      className={`cj-reward-chip cj-reward-chip-${card.reward_type}`}
                    >
                      {card.reward_type === "cashback"
                        ? "Cashback"
                        : card.reward_type === "miles"
                          ? "Miles"
                          : "Points"}
                    </span>
                  )}
                </div>
                {card.previous_names && card.previous_names.length > 0 && (
                  <div
                    style={{
                      fontSize: 13,
                      color: "var(--muted)",
                      marginTop: 8,
                      fontStyle: "italic",
                    }}
                  >
                    Previously {card.previous_names.join(", ")}
                  </div>
                )}
                {tagline && <p className="cj-overview-tagline">{tagline}</p>}
              </div>
              <div className="cj-overview-img">
                <CardImage
                  cardImageLink={card.card_image_link}
                  alt={card.card_name}
                  width={260}
                  height={164}
                  priority
                  sizes="(max-width: 768px) 240px, 260px"
                />
              </div>
            </div>

            <div className="cj-readoff">
              <div className="cj-readoff-cell">
                <div className="cj-readoff-k">Annual fee</div>
                <div className="cj-readoff-v">
                  {card.annual_fee !== undefined
                    ? card.annual_fee === 0
                      ? "$0"
                      : `$${card.annual_fee.toLocaleString()}`
                    : "—"}
                </div>
                <div className="cj-readoff-foot">
                  {card.annual_fee === 0
                    ? "No fee"
                    : card.annual_fee_intro && card.annual_fee_intro.value !== card.annual_fee
                      ? `$${card.annual_fee_intro.value} first ${card.annual_fee_intro.months === 12 ? "year" : `${card.annual_fee_intro.months} mo`}`
                      : "Per year"}
                  <WireChip
                    entry={latestWireByField.annual_fee}
                    label="Annual fee"
                    format={(v) => formatWireValue(v, "annual_fee")}
                  />
                </div>
              </div>
              <div
                className={`cj-readoff-cell${bonusDisplay ? " cj-readoff-bonus" : ""}`}
              >
                <div className="cj-readoff-k">Sign up bonus</div>
                <div className="cj-readoff-v cj-accent">
                  {bonusDisplay ? bonusDisplay.value : "—"}
                </div>
                <div className="cj-readoff-foot">
                  {bonusDisplay ? bonusDisplay.sub : "No current offer"}
                  <WireChip
                    entry={latestWireByField.signup_bonus_value}
                    label="Signup bonus"
                    format={(v) => formatWireValue(v, "signup_bonus_value")}
                  />
                </div>
              </div>
              <div className="cj-readoff-cell">
                <div className="cj-readoff-k">Credits</div>
                <div className="cj-readoff-v">
                  {headlineCredits ?? "—"}
                </div>
                <div className="cj-readoff-foot">
                  {[
                    creditBenefits.length > 0
                      ? `${creditBenefits.length} credit${creditBenefits.length !== 1 ? "s" : ""}`
                      : null,
                    perkBenefits.length > 0
                      ? `${perkBenefits.length} perk${perkBenefits.length !== 1 ? "s" : ""}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ") || "No tracked credits"}
                </div>
              </div>
              <div className="cj-readoff-cell">
                <div className="cj-readoff-k">Median FICO</div>
                <div className="cj-readoff-v">
                  {card.approved_median_credit_score ?? "—"}
                </div>
                <div className="cj-readoff-foot">Approved</div>
              </div>
              <div className="cj-readoff-cell">
                <div className="cj-readoff-k">Median income</div>
                <div className="cj-readoff-v">
                  {card.approved_median_income
                    ? `$${card.approved_median_income.toLocaleString()}`
                    : "—"}
                </div>
                <div className="cj-readoff-foot">Approved</div>
              </div>
            </div>

            {ourTake ? (
              <div className="cj-take">
                <div className="cj-take-label">Our take</div>
                <p className="cj-take-body">{ourTake}</p>
                {bestRankings.length > 0 && (
                  <div className="cj-take-awards" aria-label="Top placements on best-of lists">
                    <span className="cj-take-awards-label">Featured in</span>
                    <div className="cj-take-awards-list">
                      {bestRankings.map((r) => (
                        <Link
                          key={r.slug}
                          href={`/best/${r.slug}`}
                          className={`cj-award-chip cj-award-chip-rank-${r.rank}`}
                        >
                          <span className="cj-award-rank">#{r.rank}</span>
                          <span className="cj-award-title">{r.title}</span>
                        </Link>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : bestRankings.length > 0 ? (
              <div className="cj-featured" aria-label="Top placements on best-of lists">
                <span className="cj-take-awards-label">Featured in</span>
                <div className="cj-take-awards-list">
                  {bestRankings.map((r) => (
                    <Link
                      key={r.slug}
                      href={`/best/${r.slug}`}
                      className={`cj-award-chip cj-award-chip-rank-${r.rank}`}
                    >
                      <span className="cj-award-rank">#{r.rank}</span>
                      <span className="cj-award-title">{r.title}</span>
                    </Link>
                  ))}
                </div>
              </div>
            ) : null}
          </section>

          {/* Mobile-only welcome offer / apply box, shown above section 02 */}
          <div className="cj-apply-mobile">{applyBlock}</div>

          {/* Earn & credits */}
          <section id="earn" className="cj-section">
            <div className="cj-section-num">{sectionNumbers.earn} · earn &amp; credits</div>
            <h2 className="cj-section-h2">
              Earn rates <em className="cj-section-accent">&amp; credits</em>
            </h2>

            <div className="cj-two-up">
              <div>
                <div className="cj-table-label">Earn rates</div>
                {sortedRewards.length > 0 ? (
                  <table className="cj-table">
                    <thead>
                      <tr>
                        <th>Category</th>
                        <th className="cj-tr">Rate</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sortedRewards.map((r) => {
                        let lbl: string;
                        if (r.category === "top_category") {
                          // When a card has multiple top_category blocks (Venmo:
                          // 3% top, 2% second-highest), label them by tier rather
                          // than duplicating "Top spend category".
                          const topBlocks = sortedRewards.filter((x) => x.category === "top_category");
                          const tierIdx = topBlocks.findIndex((x) => x === r);
                          if (r.choices && r.choices > 1) {
                            lbl = `Top ${r.choices} spend categories`;
                          } else if (topBlocks.length > 1) {
                            const tierLabels = ["Top spend category", "2nd-highest spend category", "3rd-highest spend category"];
                            lbl = tierLabels[tierIdx] ?? `${tierIdx + 1}th-highest spend category`;
                          } else {
                            lbl = "Top spend category";
                          }
                        } else if (r.category === "selected_categories") {
                          lbl = r.choices === 1
                            ? "Choose 1 category"
                            : `Choose ${r.choices ?? ""} categories`;
                        } else if (r.category === "rotating") {
                          // Legacy fallback for cards still served with the old
                          // overloaded `rotating` category before CDN repropagates.
                          if (r.mode === "user_choice") {
                            lbl = r.choices === 1
                              ? "Choose 1 category"
                              : `Choose ${r.choices ?? ""} categories`;
                          } else if (r.mode === "auto_top_spend") {
                            lbl = r.choices && r.choices > 1
                              ? `Top ${r.choices} spend categories`
                              : "Top spend category";
                          } else {
                            lbl = "Rotating categories";
                          }
                        } else {
                          lbl = categoryLabels[r.category] || r.category;
                        }
                        return (
                          <tr key={`${r.category}-${r.value}-${r.unit}`}>
                            <td>
                              <div className="cj-cell-primary cj-reward-cat">
                                <CategoryIcon
                                  category={r.category}
                                  className={`cj-reward-icon${r.category === "everything_else" ? " cj-reward-icon-muted" : ""}`}
                                />
                                <span>{lbl}</span>
                              </div>
                              {r.note && (
                                <div className="cj-cell-detail">{r.note}</div>
                              )}
                              {r.expires && (
                                <div className="cj-cell-detail cj-reward-expires">
                                  {`Through ${formatExpiresDate(r.expires)}`}
                                </div>
                              )}
                              {r.spend_cap && (
                                <div className="cj-cell-detail">
                                  {formatRewardCapCaveat(r)}
                                </div>
                              )}
                              {r.current_categories && r.current_period && (
                                <div className="cj-cell-detail">
                                  {r.current_period}:{" "}
                                  {r.current_categories
                                    .map((c) => {
                                      const id = typeof c === "string" ? c : c.category;
                                      return categoryLabels[id] || id;
                                    })
                                    .join(", ")}
                                </div>
                              )}
                              {r.eligible_categories &&
                                (r.mode === "user_choice" ||
                                  r.mode === "auto_top_spend") && (
                                  <div className="cj-cell-detail">
                                    Eligible:{" "}
                                    {r.eligible_categories
                                      .map((c) => categoryLabels[c] || c)
                                      .join(", ")}
                                  </div>
                                )}
                            </td>
                            <td className="cj-tr">
                              <span className="cj-rate-mono cj-eff-pct">
                                {formatRewardValue(r)}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                ) : (
                  <div className="cj-cell-detail">No rewards listed.</div>
                )}
                {card.reward_type &&
                  card.reward_type !== "cashback" &&
                  (() => {
                    const v = getValuationDetails(card.card_name);
                    if (!v?.toolSlug) return null;
                    const unit = card.reward_type === "miles" ? "mile" : "point";
                    return (
                      <div
                        style={{
                          marginTop: 10,
                          fontSize: 12,
                          color: "var(--muted)",
                        }}
                      >
                        Estimated value:{" "}
                        <Link
                          href={`/tools/${v.toolSlug}-to-usd`}
                          style={{ color: "var(--accent)" }}
                        >
                          {v.cpp.toFixed(1)}¢/{unit}
                        </Link>
                      </div>
                    );
                  })()}
              </div>

              <div>
                <div className="cj-table-label">Credits &amp; rebates</div>
                {creditBenefits.length > 0 ? (
                  <table className="cj-table">
                    <thead>
                      <tr>
                        <th>Benefit</th>
                        <th className="cj-tr">Value</th>
                      </tr>
                    </thead>
                    <tbody>
                      {creditBenefits.map((b, i) => (
                        <tr key={`${b.name}-${i}`}>
                          <td>
                            <div className="cj-cell-primary">{b.name}</div>
                            <div className="cj-cell-detail">{b.description}</div>
                          </td>
                          <td className="cj-tr">
                            {formatBenefitValue(b)}
                            {frequencyLabel(b) && (
                              <span className="cj-cell-detail"> {frequencyLabel(b)}</span>
                            )}
                          </td>
                        </tr>
                      ))}
                      {headlineCredits && (
                        <tr className="cj-row-total">
                          <td>
                            <span className="cj-row-total-label">
                              Total annual credits
                            </span>
                          </td>
                          <td className="cj-tr">
                            <span className="cj-row-total-v">
                              {headlineCredits}
                            </span>
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                ) : (
                  <div className="cj-cell-detail">
                    No credits or rebates tracked.
                  </div>
                )}
              </div>
            </div>

            {perkBenefits.length > 0 && (
              <div className="cj-perks-wrap">
                <div className="cj-table-label">Perks &amp; protections</div>
                <div className="cj-perks">
                  {perkBenefits.map((b, i) => (
                    <div className="cj-perk" key={`${b.name}-${i}`}>
                      <div className="cj-cell-primary">{b.name}</div>
                      <div className="cj-cell-detail">{b.description}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>

          {/* Card details */}
          {(card.apr ||
            typeof card.foreign_transaction_fee === "boolean") && (
            <section id="details" className="cj-section">
              <div className="cj-section-num">{sectionNumbers.details} · card details</div>
              <h2 className="cj-section-h2">
                Card <em className="cj-section-accent">details</em>
              </h2>
              <table className="cj-table">
                <tbody>
                  {card.apr?.regular && (
                    <tr>
                      <td>
                        <div className="cj-cell-primary">Regular APR</div>
                      </td>
                      <td className="cj-tr">
                        {card.apr.regular.min === card.apr.regular.max
                          ? `${card.apr.regular.min}%`
                          : `${card.apr.regular.min}%–${card.apr.regular.max}%`}{" "}
                        variable
                      </td>
                    </tr>
                  )}
                  {card.apr?.purchase_intro && (
                    <tr>
                      <td>
                        <div className="cj-cell-primary">
                          Intro APR on purchases
                        </div>
                      </td>
                      <td className="cj-tr">
                        {card.apr.purchase_intro.rate}% for{" "}
                        {card.apr.purchase_intro.months} months
                      </td>
                    </tr>
                  )}
                  {card.apr?.balance_transfer_intro && (
                    <tr>
                      <td>
                        <div className="cj-cell-primary">
                          Intro APR on balance transfers
                        </div>
                      </td>
                      <td className="cj-tr">
                        {card.apr.balance_transfer_intro.rate}% for{" "}
                        {card.apr.balance_transfer_intro.months} months
                      </td>
                    </tr>
                  )}
                  {typeof card.foreign_transaction_fee === "boolean" && (
                    <tr>
                      <td>
                        <div className="cj-cell-primary">
                          Foreign transaction fee
                        </div>
                      </td>
                      <td className="cj-tr">
                        {card.foreign_transaction_fee ? "Yes" : "None"}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </section>
          )}

          {/* Approval odds */}
          <section id="odds" className="cj-section">
            <div className="cj-section-num">{sectionNumbers.odds} · approval odds</div>
            <div className="cj-odds-header">
              <h2 className="cj-section-h2">
                Approval <em className="cj-section-accent">odds</em>
              </h2>
              {(card.total_records || 0) > 0 && (
                <div className="cj-odds-meta">
                  n = {card.total_records!.toLocaleString()}
                  {(card.approved_count || 0) > 0 && (
                    <>
                      {" · "}
                      {card.approved_count!.toLocaleString()} approved
                    </>
                  )}
                  {(card.rejected_count || 0) > 0 && (
                    <>
                      {" · "}
                      {card.rejected_count!.toLocaleString()} denied
                    </>
                  )}
                </div>
              )}
            </div>

            {hasOddsCharts ? (
              <>
                <div className="cj-graph-tabs cj-odds-view-tabs" role="tablist" style={{ marginTop: 8 }}>
                  <button
                    role="tab"
                    type="button"
                    aria-selected={oddsView === 'charts'}
                    className={`cj-graph-tab${oddsView === 'charts' ? ' active' : ''}`}
                    onClick={() => setOddsView('charts')}
                  >
                    Charts
                  </button>
                  <button
                    role="tab"
                    type="button"
                    aria-selected={oddsView === 'data'}
                    className={`cj-graph-tab${oddsView === 'data' ? ' active' : ''}`}
                    onClick={() => setOddsView('data')}
                  >
                    Raw data
                    {records.length > 0 && (
                      <span style={{ opacity: 0.6, marginLeft: 6 }}>
                        ({records.length})
                      </span>
                    )}
                  </button>
                </div>
                {oddsView === 'charts' ? (
                <>
                <div className="cj-stat-strip">
                  <div className="cj-stat">
                    <div className="cj-stat-k">Median FICO</div>
                    <div className="cj-stat-v">
                      {card.approved_median_credit_score ?? "—"}
                    </div>
                  </div>
                  <div className="cj-stat">
                    <div className="cj-stat-k">Median income</div>
                    <div className="cj-stat-v">
                      {card.approved_median_income
                        ? `$${card.approved_median_income.toLocaleString()}`
                        : "—"}
                    </div>
                  </div>
                  <div className="cj-stat">
                    <div className="cj-stat-k">Credit history</div>
                    <div className="cj-stat-v">{creditLength ?? "—"}</div>
                  </div>
                </div>

                {(() => {
                  const tabs: {
                    id: "score" | "history" | "limit";
                    label: string;
                    chart: React.ReactNode;
                  }[] = [];
                  if (hasChartOne) {
                    tabs.push({
                      id: "score",
                      label: "Credit Score / Income",
                      chart: (
                        <ScatterPlot
                          title="Credit Score vs Income"
                          xAxis="Credit Score"
                          yAxis="Income (USD)"
                          yPrefix="$"
                          series={[
                            { name: "Accepted", color: "#15803d", data: chartOne[0] || [] },
                            {
                              name: "Rejected",
                              color: "#d23a62",
                              data: withDenialReasons(
                                chartOne[1] || [],
                                (r) => r.credit_score,
                                (r) => r.listed_income,
                              ),
                            },
                          ]}
                        />
                      ),
                    });
                  }
                  if (hasChartTwo) {
                    tabs.push({
                      id: "history",
                      label: "Length of Credit / Credit Score",
                      chart: (
                        <ScatterPlot
                          title="Length of Credit vs Credit Score"
                          xAxis="Length of Credit (Year)"
                          yAxis="Credit Score"
                          xSuffix=" yr"
                          series={[
                            { name: "Accepted", color: "#15803d", data: chartTwo[0] || [] },
                            {
                              name: "Rejected",
                              color: "#d23a62",
                              data: withDenialReasons(
                                chartTwo[1] || [],
                                (r) => r.length_credit,
                                (r) => r.credit_score,
                              ),
                            },
                          ]}
                        />
                      ),
                    });
                  }
                  if (hasChartThree) {
                    tabs.push({
                      id: "limit",
                      label: "Income / Credit Limit",
                      chart: (
                        <ScatterPlot
                          title="Income vs Starting Credit Limit"
                          xAxis="Income (USD)"
                          yAxis="Starting Credit Limit (USD)"
                          xPrefix="$"
                          yPrefix="$"
                          trendline
                          series={[
                            { name: "Accepted", color: "#15803d", data: chartThree[0] || [] },
                          ]}
                        />
                      ),
                    });
                  }
                  if (tabs.length === 0) return null;
                  const current =
                    tabs.find((t) => t.id === activeChart) ?? tabs[0];
                  return (
                    <div className="cj-chart-stage" style={{ marginTop: 24 }}>
                      {tabs.length > 1 && (
                        <div className="cj-graph-tabs" role="tablist">
                          {tabs.map((t) => (
                            <button
                              key={t.id}
                              role="tab"
                              type="button"
                              aria-selected={current.id === t.id}
                              className={`cj-graph-tab${current.id === t.id ? " active" : ""}`}
                              onClick={() => setActiveChart(t.id)}
                            >
                              {t.label}
                            </button>
                          ))}
                        </div>
                      )}
                      <div className="cj-chart-body" key={current.id}>
                        <ErrorBoundary fallback={<ChartErrorFallback />}>
                          {current.chart}
                        </ErrorBoundary>
                      </div>
                    </div>
                  );
                })()}
                </>
                ) : (
                  <CardRecordsTable records={records} />
                )}

                {card.accepting_applications && (
                  <div className="cj-verdict" style={{ marginTop: 20 }}>
                    Have you applied for this card?{" "}
                    {authState.isAuthenticated ? (
                      <button
                        type="button"
                        onClick={() => setShowModal(true)}
                        style={{
                          background: "transparent",
                          border: 0,
                          color: "var(--accent)",
                          fontWeight: 600,
                          cursor: "pointer",
                          padding: 0,
                        }}
                      >
                        Submit a data point →
                      </button>
                    ) : (
                      <Link
                        href={`/login?redirect=${encodeURIComponent(`/card/${card.slug}?submit=true`)}`}
                        rel="nofollow"
                        style={{ color: "var(--accent)", fontWeight: 600 }}
                      >
                        Log in to submit a data point →
                      </Link>
                    )}
                  </div>
                )}
              </>
            ) : (card.total_records || 0) > 0 ? (
              <div className="cj-verdict">
                Limited data — n = {(card.total_records || 0).toLocaleString()}.
                Charts appear once we have {MIN_DATA_POINTS_FOR_CHARTS}+ data
                points. Submit yours to help.{" "}
                {authState.isAuthenticated ? (
                  <button
                    type="button"
                    onClick={() => setShowModal(true)}
                    style={{
                      background: "transparent",
                      border: 0,
                      color: "var(--accent)",
                      fontWeight: 600,
                      cursor: "pointer",
                      padding: 0,
                    }}
                  >
                    Submit →
                  </button>
                ) : (
                  <Link
                    href={`/login?redirect=${encodeURIComponent(`/card/${card.slug}?submit=true`)}`}
                    rel="nofollow"
                    style={{ color: "var(--accent)", fontWeight: 600 }}
                  >
                    Log in to submit →
                  </Link>
                )}
              </div>
            ) : (
              <div className="cj-verdict">
                We&apos;re still collecting data on this card. Submit a data
                point to help.{" "}
                {authState.isAuthenticated ? (
                  <button
                    type="button"
                    onClick={() => setShowModal(true)}
                    style={{
                      background: "transparent",
                      border: 0,
                      color: "var(--accent)",
                      fontWeight: 600,
                      cursor: "pointer",
                      padding: 0,
                    }}
                  >
                    Submit →
                  </button>
                ) : (
                  <Link
                    href={`/login?redirect=${encodeURIComponent(`/card/${card.slug}?submit=true`)}`}
                    rel="nofollow"
                    style={{ color: "var(--accent)", fontWeight: 600 }}
                  >
                    Log in to submit →
                  </Link>
                )}
              </div>
            )}
          </section>

          {/* Product changes — only renders once at least one member has
              logged a change in or out of this card. */}
          {hasProductChanges && productChanges && (
            <section id="changes" className="cj-section">
              <div className="cj-section-num">{sectionNumbers.changes} · product changes</div>
              <h2 className="cj-section-h2">
                Product <em className="cj-section-accent">changes</em>
              </h2>
              <p className="pcf-lede">
                Where cardholders came from before landing on this card, and
                what they moved it to afterwards. Thicker flows carry a larger
                share of the changes in that direction.
              </p>
              <ProductChangeFlow
                cardName={card.card_name}
                cardImageLink={card.card_image_link}
                inbound={productChanges.inbound}
                outbound={productChanges.outbound}
                inboundTotal={productChanges.inboundTotal}
                outboundTotal={productChanges.outboundTotal}
                walletTotal={productChanges.walletTotal}
                redditTotal={productChanges.redditTotal}
              />
            </section>
          )}

          {/* News */}
          {newsEntries.length > 0 && (
            <section id="wire" className="cj-section">
              <div className="cj-section-num">{sectionNumbers.wire} · news</div>
              <h2 className="cj-section-h2">
                In the <em className="cj-section-accent">news</em>
              </h2>
              <div className="cj-tape">
                <div className="cj-tape-head">
                  <div>When</div>
                  <div>Event</div>
                  <div className="cj-tape-res">Source</div>
                </div>
                {newsEntries.map((n, i) => {
                  const dateText = new Date(n.date).toLocaleDateString(
                    "en-US",
                    { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" },
                  );
                  const tag = n.tags[0] as NewsTag | undefined;
                  return (
                    <Link
                      key={`n-${n.id}-${i}`}
                      href={`/news/${n.id}`}
                      className="cj-tape-row"
                    >
                      <div className="cj-tape-when">{dateText}</div>
                      <div className="cj-tape-event">
                        <span className="cj-tape-field">{n.title}</span>
                        <div className="cj-tape-mob-meta">
                          <span className="cj-tape-mob-date">{dateText}</span>
                          <span className="cj-news-tag">
                            {tag ? tagLabels[tag] : "NEWS"}
                          </span>
                        </div>
                      </div>
                      <div className="cj-tape-res">
                        <span className="cj-news-tag">
                          {tag ? tagLabels[tag] : "NEWS"}
                        </span>
                      </div>
                    </Link>
                  );
                })}
              </div>
            </section>
          )}

          {/* Reading */}
          {articles.length > 0 && (
            <section id="reading" className="cj-section">
              <div className="cj-section-num">{sectionNumbers.reading} · reading</div>
              <h2 className="cj-section-h2">
                Further <em className="cj-section-accent">reading</em>
              </h2>
              <div className="cj-tape cj-tape-reading">
                <div className="cj-tape-head">
                  <div>Title</div>
                  <div className="cj-tape-res">Read</div>
                </div>
                {articles.slice(0, 8).map((a) => {
                  const articleDateText = a.date
                    ? new Date(a.date).toLocaleDateString("en-US", {
                        year: "numeric",
                        month: "short",
                        day: "numeric",
                        timeZone: "UTC",
                      })
                    : "";
                  return (
                    <Link
                      key={a.id}
                      href={`/articles/${a.slug}`}
                      className="cj-tape-row"
                    >
                      <div className="cj-tape-event">
                        <span className="cj-tape-field">{a.title}</span>
                        {articleDateText && (
                          <span className="cj-tape-meta">
                            {articleDateText}
                          </span>
                        )}
                      </div>
                      <div className="cj-tape-res">{a.reading_time} min</div>
                    </Link>
                  );
                })}
              </div>
            </section>
          )}

          {/* Comments: always shown, last numbered section. */}
          <section id="comments" className="cj-section">
            <div className="cj-section-num">{sectionNumbers.comments} · comments</div>
            <h2 className="cj-section-h2">
              Reader <em className="cj-section-accent">comments</em>
            </h2>
            <CommentsSection contentType="card" contentKey={card.slug} embedded />
          </section>

          {/* "What to get instead". Lives at the very bottom of the main
              column: at the top it sat outside the .cj-layout grid, which left
              a dead white gutter beside it and pushed the card itself below the
              fold. Down here it inherits the column width and reads as a
              closing recommendation, after the reader has seen what the card
              actually was.

              build-cards.js only populates replacement_cards_info on closed
              cards, so the open-card guard is belt-and-braces against a data
              mistake rendering a competitor list on a live card. */}
          {hasReplacements && (
            <ReplacementCards
              cards={replacementCards}
              surface="card_page"
              sourceId={card.slug}
              anchorId={REPLACEMENTS_ANCHOR}
              intro="This card is closed to new applicants. These are open and cover the same ground:"
            />
          )}
        </main>

        {/* Right rail */}
        <aside className="cj-rail">
          {applyBlock}

          {(wireEntries.length > 0 || subChanges.length > 0) && (
            <div className="cj-rail-block cj-wire-rail">
              <div className="cj-rail-label">Card wire</div>
              {highestSub &&
                (() => {
                  // A no-longer-accepting card can't have a "live" bonus, even
                  // if its stored value still matches the record — grey it out.
                  const liveNow =
                    highestSub.isCurrent &&
                    card.accepting_applications !== false;
                  return (
                    <div
                      className={`cj-wire-high${liveNow ? "" : " cj-wire-high-stale"}`}
                    >
                      <span className="cj-wire-high-label">
                        Highest bonus on record
                      </span>
                      <span className="cj-wire-high-val">
                        {highestSub.label}
                      </span>
                      {liveNow ? (
                        <span className="cj-wire-high-now">Live now</span>
                      ) : (
                        highestSub.asOf && (
                          <span className="cj-wire-high-date">
                            last offered {highestSub.asOf}
                          </span>
                        )
                      )}
                    </div>
                  );
                })()}
              {subChanges.length > 0 && card.signup_bonus && (
                <SubHistoryChart
                  changes={subChanges}
                  format={(v) => formatBonusValue(v, card.signup_bonus!.type)}
                />
              )}
              {wireEntries.length > 0 && (
                <ul className="cj-wire-rail-list">
                  {wireEntries.map((w) => {
                    const dir = wireDirection(w.field, w.old_value, w.new_value);
                    const dirClass = dir ? ` cj-wire-${dir}` : "";
                    const date = new Date(w.changed_at).toLocaleDateString(
                      "en-US",
                      { month: "short", day: "numeric", timeZone: "UTC" },
                    );
                    return (
                      <li key={w.id} className="cj-wire-rail-row">
                        <div className="cj-wire-rail-meta">
                          <span className="cj-wire-rail-date">{date}</span>
                          <span className="cj-wire-rail-field">
                            {fieldLabel[w.field] || w.field}
                          </span>
                        </div>
                        <div className="cj-wire-rail-change">
                          <span className="cj-wire-rail-old">
                            {formatWireValue(w.old_value, w.field)}
                          </span>
                          <span className={`cj-wire-rail-arrow${dirClass}`}>
                            →
                          </span>
                          <span className={`cj-wire-rail-new${dirClass}`}>
                            {formatWireValue(w.new_value, w.field)}
                          </span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
              <p className="cj-wire-rail-note">Tracked since April 2026</p>
            </div>
          )}

          <RateCardStars
            cardName={card.card_name}
            cardId={card.db_card_id ?? card.card_id}
            slug={card.slug}
            cardImageLink={card.card_image_link}
            bank={card.bank}
            ratings={ratings}
          />

          <Link
            href={`/compare?cards=${card.slug}`}
            className="cj-rail-cta"
          >
            <ScaleIcon className="cj-rail-cta-icon" />
            Compare cards
          </Link>

          {frequentlyComparedCards.length > 0 && (
            <div className="cj-rail-block">
              <div className="cj-rail-label">Often compared with</div>
              {frequentlyComparedCards.map((c) => (
                <Link
                  key={c.slug}
                  href={`/compare?cards=${card.slug},${c.slug}`}
                  className="cj-sim-row cj-sim-row--vs"
                  aria-label={`Compare ${card.card_name} vs ${c.card_name}`}
                >
                  <span className="cj-sim-vs">vs</span>
                  <div className="cj-sim-img">
                    <CardImage
                      cardImageLink={c.card_image_link}
                      alt={c.card_name}
                      width={48}
                      height={30}
                      style={{ width: 48, height: 30, objectFit: "contain" }}
                    />
                  </div>
                  <div className="cj-sim-body">
                    <div className="cj-sim-name">{c.card_name}</div>
                    <div className="cj-sim-meta">{c.bank}</div>
                  </div>
                  <span className="cj-sim-arrow" aria-hidden="true">→</span>
                </Link>
              ))}
            </div>
          )}

          {similarCards.length > 0 && (
            <div className="cj-rail-block">
              <div className="cj-rail-label">Alternatives</div>
              {similarCards.slice(0, 4).map((c) => {
                const fee =
                  c.annual_fee !== undefined
                    ? c.annual_fee === 0
                      ? "$0"
                      : `$${c.annual_fee}`
                    : "—";
                return (
                  <Link
                    key={c.slug}
                    href={`/card/${c.slug}`}
                    className="cj-sim-row"
                  >
                    <div className="cj-sim-img">
                      <CardImage
                        cardImageLink={c.card_image_link}
                        alt={c.card_name}
                        width={48}
                        height={30}
                        sizes="48px"
                      />
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <div
                        className="cj-sim-name"
                        style={{
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {c.card_name}
                      </div>
                      <div className="cj-sim-meta">{c.bank}</div>
                    </div>
                    <span className="cj-sim-rate">{fee}</span>
                  </Link>
                );
              })}
            </div>
          )}
        </aside>
      </div>

      <SubmitRecordModal
        show={showModal}
        handleClose={() => {
          setShowModal(false);
          setRecordInitialResult(undefined);
        }}
        card={card}
        onSuccess={handleSubmitSuccess}
        initialResult={recordInitialResult}
      />
      <ApplyOutcomePrompt
        card={card}
        onAddDetails={(result) => {
          setRecordInitialResult(result);
          setShowModal(true);
        }}
      />
      <CardyComparePopup currentSlug={card.slug} currentName={card.card_name} currentImage={card.card_image_link} />
      <V2Footer />
    </div>
  );
}
