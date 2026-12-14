'use client';

import { useEffect, useState, useMemo, Fragment } from "react";
import { useRouter } from "next/navigation";
import CardImage from "@/components/ui/CardImage";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useAuth } from "@/auth/AuthProvider";
import { useUserSettings } from "@/user-settings/UserSettingsProvider";
import UserAvatar from "@/components/user/UserAvatar";
import { V2Footer } from "@/components/landing-v2/Chrome";
import { getAllCards, getRecords, getReferrals, deleteRecord, archiveReferral, dismissExpiredReferralWarning, getWallet, getWalletEvents, deleteAccount, reorderWallet, getNewsletterSettings, updateNewsletterSettings, NewsletterSettings, WalletCard, WalletCardEvent, Card } from "@/lib/api";
import "../landing.css";
import { getNews, getNewsCards, NewsItem, NewsTag, tagLabels } from "@/lib/news";
import { ProfileSkeleton } from "@/components/ui/Skeleton";
import ProfileLoader from "./ProfileLoader";
import { amortizedAnnualValue, categoryLabels, isCreditBenefit, isStaleRotation } from "@/lib/cardDisplayUtils";
import { TrashIcon, DocumentTextIcon, LinkIcon, ExclamationTriangleIcon, PencilIcon } from "@heroicons/react/24/outline";
import { calculateApplicationRules, countCardsMissingDates } from "@/lib/applicationRules";
import posthog from "posthog-js";
import {
  createCardLookups,
  dedupeWalletByCardName,
  getEligibleReferralCards,
  getRelevantNews,
  getTotalAnnualFees,
  getWalletDisplayNames,
  getWalletVisibility,
  isCardInactive,
} from "./profileSelectors";

const ReferralModal = dynamic(() => import("@/components/forms/ReferralModal"), { ssr: false, loading: () => null });
const AddToWalletModal = dynamic(() => import("@/components/wallet/AddToWalletModal"), { ssr: false, loading: () => null });
const EditWalletCardModal = dynamic(() => import("@/components/wallet/EditWalletCardModal"), { ssr: false, loading: () => null });
const ProductChangeModal = dynamic(() => import("@/components/wallet/ProductChangeModal"), { ssr: false, loading: () => null });
const CloseCardModal = dynamic(() => import("@/components/wallet/CloseCardModal"), { ssr: false, loading: () => null });
const SelectCategoriesModal = dynamic(() => import("@/components/wallet/SelectCategoriesModal"), { ssr: false, loading: () => null });
const BestCardByCategory = dynamic(() => import("@/components/wallet/BestCardByCategory"), { ssr: false, loading: () => null });
const BestCardHere = dynamic(() => import("@/components/wallet/BestCardHere"), { ssr: false, loading: () => null });
const WalletBenefits = dynamic(() => import("@/components/wallet/WalletBenefits"), { ssr: false, loading: () => null });
const SubmitRecordModal = dynamic(() => import("@/components/forms/SubmitRecordModal"), { ssr: false, loading: () => null });
const SubmitRecordCardPicker = dynamic(() => import("@/components/forms/SubmitRecordCardPicker"), { ssr: false, loading: () => null });
const RuleProgressChart = dynamic(() => import("@/components/charts/RuleProgressChart"), {
  ssr: false,
  loading: () => <div className="cj-rule" style={{ opacity: 0.4 }} />,
});

interface RecordItem {
  record_id: number;
  card_id: number;
  card_name: string;
  card_image_link?: string;
  credit_score: number;
  credit_score_source?: number;
  listed_income: number;
  length_credit: number;
  result: boolean;
  starting_credit_limit?: number | null;
  reason_denied?: string | null;
  bank_customer?: boolean | number;
  inquiries_3?: number | null;
  inquiries_12?: number | null;
  inquiries_24?: number | null;
  submit_datetime: string;
  date_applied: string;
}

interface Referral {
  referral_id: number;
  card_id: string;
  card_name: string;
  card_image_link?: string;
  referral_link: string;
  card_referral_link?: string;
  admin_approved: boolean;
  archived_at?: string | null;
  archived_reason?: string | null;
  validation_status?: 'valid' | 'expired' | 'unreachable' | null;
  last_validated_at?: string | null;
  impressions?: number;
  clicks?: number;
  unique_clicks?: number;
}

// A referral was auto-archived by the referral validity check when
// archived_reason starts with "auto:". Used in the profile referrals tab
// to surface a "this link expired" banner + "add replacement" CTA.
function isAutoArchivedReferral(r: Pick<Referral, 'archived_at' | 'archived_reason'>): boolean {
  return !!r.archived_at && typeof r.archived_reason === 'string' && r.archived_reason.startsWith('auto:');
}

// An admin rejected the link (archived_reason "rejected: ..."). Deliberately
// silent: the link drops out of the active list with no notice, the same way
// a held data point gives the submitter no signal.
function isRejectedReferral(r: Pick<Referral, 'archived_at' | 'archived_reason'>): boolean {
  return !!r.archived_at && typeof r.archived_reason === 'string' && r.archived_reason.startsWith('rejected:');
}

function isWalletArchivedReferral(r: Pick<Referral, 'archived_at' | 'archived_reason'>): boolean {
  return !!r.archived_at && typeof r.archived_reason === 'string' && r.archived_reason.startsWith('wallet:');
}

// An auto-archived referral only "needs attention" until the user submits a
// replacement for the same card. A replacement is any non-archived referral
// on that card_id — including one still "in review" (admin_approved = false),
// since the user has already done their part. Without this, the expired
// banner and the tab's "needs attention" badge would persist after a
// replacement is submitted, and the banner's CTA would flip to a misleading
// "card not held" (getEligibleReferralCards excludes any card that already
// has a non-archived referral).
function getUnreplacedAutoArchivedReferrals<
  T extends Pick<Referral, 'archived_at' | 'archived_reason' | 'card_id'>,
>(referrals: T[]): T[] {
  const replacedCardIds = new Set(
    referrals.filter((r) => !r.archived_at).map((r) => String(r.card_id)),
  );
  return referrals.filter(
    (r) => isAutoArchivedReferral(r) && !replacedCardIds.has(String(r.card_id)),
  );
}

// A card can accumulate several expired links over time (a replacement link
// can itself expire later), but the user can only act once per card, so the
// banner and the "needs attention" badge count cards, not links. The most
// recently flagged referral represents the card; impressions/clicks are
// summed across all of that card's expired links.
interface ExpiredReferralGroup {
  latest: Referral;
  linkCount: number;
  impressions: number;
  clicks: number;
}

function autoArchivedFlaggedAt(r: Referral): string {
  return r.last_validated_at ?? r.archived_at ?? '';
}

function groupUnreplacedAutoArchivedByCard(referrals: Referral[]): ExpiredReferralGroup[] {
  const groups = new Map<string, ExpiredReferralGroup>();
  for (const r of getUnreplacedAutoArchivedReferrals(referrals)) {
    const group = groups.get(String(r.card_id));
    if (!group) {
      groups.set(String(r.card_id), {
        latest: r,
        linkCount: 1,
        impressions: r.impressions ?? 0,
        clicks: r.clicks ?? 0,
      });
      continue;
    }
    group.linkCount += 1;
    group.impressions += r.impressions ?? 0;
    group.clicks += r.clicks ?? 0;
    if (autoArchivedFlaggedAt(r) > autoArchivedFlaggedAt(group.latest)) {
      group.latest = r;
    }
  }
  return Array.from(groups.values());
}

type TabKey = 'cards' | 'rewards' | 'benefits' | 'applications' | 'referrals' | 'settings' | 'news' | 'more';

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatRenewal(month?: number, year?: number): { display: string; sortKey: number } | null {
  if (!month || !year) return null;
  const now = new Date();
  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  let renewalYear = year + 1;
  while (new Date(renewalYear, month - 1, 1).getTime() < todayMidnight) {
    renewalYear += 1;
  }
  const date = new Date(renewalYear, month - 1, 1);
  return { display: `${MONTHS_SHORT[month - 1]} ${renewalYear}`, sortKey: date.getTime() };
}

function daysUntil(timestamp: number): number {
  return Math.ceil((timestamp - Date.now()) / (1000 * 60 * 60 * 24));
}

// Wallet display order: rows the user has explicitly dragged (sort_order set)
// come first in their persisted order; the rest fall back to acquired date desc
// (newest first), with `created_at` as the final tiebreaker.
function sortWalletForDisplay(rows: WalletCard[]): WalletCard[] {
  return rows.slice().sort((a, b) => {
    const aHas = a.sort_order != null;
    const bHas = b.sort_order != null;
    if (aHas && bHas) return (a.sort_order as number) - (b.sort_order as number);
    if (aHas) return -1;
    if (bHas) return 1;
    const aYear = a.acquired_year ?? -Infinity;
    const bYear = b.acquired_year ?? -Infinity;
    if (aYear !== bYear) return bYear - aYear;
    const aMonth = a.acquired_month ?? -Infinity;
    const bMonth = b.acquired_month ?? -Infinity;
    if (aMonth !== bMonth) return bMonth - aMonth;
    return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
  });
}

export default function ProfileClient() {
  const { authState, getToken, logout } = useAuth();
  const router = useRouter();
  const [records, setRecords] = useState<RecordItem[]>([]);
  const [referrals, setReferrals] = useState<Referral[]>([]);
  const [walletCards, setWalletCards] = useState<WalletCard[]>([]);
  const [allCards, setAllCards] = useState<Card[]>([]);
  const [newsItems, setNewsItems] = useState<NewsItem[]>([]);
  const [walletLoaded, setWalletLoaded] = useState(false);
  const [recordsLoaded, setRecordsLoaded] = useState(false);
  const [referralsLoaded, setReferralsLoaded] = useState(false);
  const [showReferralModal, setShowReferralModal] = useState(false);
  // When the user clicks "add replacement" on an auto-archived referral
  // row, we open the ReferralModal pre-selected to that card_id so they
  // can skip the picker. Cleared on modal close.
  const [replacementForCardId, setReplacementForCardId] = useState<string | null>(null);
  const [showWalletModal, setShowWalletModal] = useState(false);
  const [deletingRecordId, setDeletingRecordId] = useState<number | null>(null);
  const [archivingReferralId, setArchivingReferralId] = useState<number | null>(null);
  const [dismissingCardId, setDismissingCardId] = useState<string | null>(null);
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [openWalletId, setOpenWalletId] = useState<number | null>(null);
  const [activeTab, setActiveTab] = useState<TabKey>('cards');
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [editingCard, setEditingCard] = useState<WalletCard | null>(null);
  const [productChangingCard, setProductChangingCard] = useState<WalletCard | null>(null);
  const [closingCard, setClosingCard] = useState<WalletCard | null>(null);
  const [walletEvents, setWalletEvents] = useState<WalletCardEvent[]>([]);
  const [submitRecordCard, setSubmitRecordCard] = useState<{ card_id: number; card_name: string; card_image_link?: string; bank: string } | null>(null);
  const [showRecordCardPicker, setShowRecordCardPicker] = useState(false);
  const [editingRecord, setEditingRecord] = useState<RecordItem | null>(null);
  const [pickingCategoriesFor, setPickingCategoriesFor] = useState<WalletCard | null>(null);
  const cardLookups = useMemo(() => createCardLookups(allCards), [allCards]);

  // Cards whose YAML defines a `user_choice` or `auto_top_spend` reward block —
  // these are the cards that can show a "pick categories" affordance.
  const cardsWithSelectableRewards = useMemo(() => {
    const set = new Set<string>();
    for (const c of allCards) {
      if ((c.rewards || []).some((r) => r.mode === 'user_choice' || r.mode === 'auto_top_spend' || r.category === 'top_category')) {
        set.add(c.card_name);
      }
    }
    return set;
  }, [allCards]);

  const eligibleReferralCards = useMemo(
    () => getEligibleReferralCards(records, walletCards, referrals.filter((r) => !r.archived_at), cardLookups),
    [records, walletCards, referrals, cardLookups]
  );

  const totalAnnualFees = useMemo(
    () => getTotalAnnualFees(walletCards, cardLookups),
    [walletCards, cardLookups]
  );

  // Apply the display sort once here so every consumer (Cards tab, drag-and-drop,
  // archived toggle) sees the same row order.
  const orderedWalletCards = useMemo(() => sortWalletForDisplay(walletCards), [walletCards]);

  // Drag-to-reorder: rebuild the wallet array with the source row moved to the
  // target row's position, write sort_order on every row so the new order
  // sticks, and persist optimistically. Revert if the server rejects.
  const handleReorderWallet = async (sourceId: number, targetId: number) => {
    if (sourceId === targetId) return;
    const previous = walletCards;
    const ordered = sortWalletForDisplay(walletCards);
    const sourceIdx = ordered.findIndex((r) => r.id === sourceId);
    const targetIdx = ordered.findIndex((r) => r.id === targetId);
    if (sourceIdx === -1 || targetIdx === -1) return;
    const next = ordered.slice();
    const [moved] = next.splice(sourceIdx, 1);
    next.splice(targetIdx, 0, moved);
    const renumbered = next.map((row, i) => ({ ...row, sort_order: i }));
    setWalletCards(renumbered);
    try {
      const token = await getToken();
      if (!token) throw new Error('Authentication required');
      await reorderWallet(renumbered.map((r) => r.id), token);
    } catch (err) {
      console.error('Reorder error:', err);
      setWalletCards(previous);
    }
  };

  const { activeWalletCards, inactiveCount } = useMemo(
    () => getWalletVisibility(orderedWalletCards, cardLookups, showArchived),
    [orderedWalletCards, cardLookups, showArchived]
  );

  const isInactiveCard = (cardName: string) => isCardInactive(cardName, cardLookups);

  const cardsWithRecords = useMemo(() => new Set(records.map(r => r.card_name)), [records]);
  const cardsWithActiveReferrals = useMemo(
    () => new Set(referrals.filter(r => !r.archived_at).map(r => r.card_name)),
    [referrals]
  );

  const applicationRules = useMemo(() => calculateApplicationRules(walletCards), [walletCards]);
  const cardsMissingDates = useMemo(() => countCardsMissingDates(walletCards), [walletCards]);

  const relevantNews = useMemo(
    () => getRelevantNews(walletCards, newsItems, cardLookups),
    [walletCards, newsItems, cardLookups]
  );

  // Total annual credits from wallet card benefits (for the snapshot stat)
  const walletDisplayNames = useMemo(() => getWalletDisplayNames(walletCards), [walletCards]);

  const annualCreditsTotals = useMemo(() => {
    // Dedupe by card_name — duplicates of the same card don't double its credits.
    const uniqueWalletCards = dedupeWalletByCardName(walletCards);
    let total = 0;
    let cardsWithCredits = 0;
    for (const wc of uniqueWalletCards) {
      const card = cardLookups.byName.get(wc.card_name);
      if (!card?.benefits?.length) continue;
      let cardTotal = 0;
      for (const b of card.benefits) {
        if (isCreditBenefit(b)) cardTotal += amortizedAnnualValue(b);
      }
      if (cardTotal > 0) {
        total += cardTotal;
        cardsWithCredits += 1;
      }
    }
    return { total: Math.round(total), cardsWithCredits };
  }, [walletCards, cardLookups]);

  // Upcoming renewals — top 3 by date
  const upcomingRenewals = useMemo(() => {
    const list: { name: string; image?: string; renewal: string; fee: number; sortKey: number; daysOut: number }[] = [];
    for (const wc of walletCards) {
      if (isInactiveCard(wc.card_name)) continue;
      const card = cardLookups.byName.get(wc.card_name);
      const fee = card?.annual_fee ?? 0;
      if (fee <= 0) continue;
      const renewal = formatRenewal(wc.acquired_month, wc.acquired_year);
      if (!renewal) continue;
      const days = daysUntil(renewal.sortKey);
      if (days < 0) continue;
      list.push({
        name: walletDisplayNames.get(wc.id) ?? wc.card_name,
        image: wc.card_image_link,
        renewal: renewal.display,
        fee,
        sortKey: renewal.sortKey,
        daysOut: days,
      });
    }
    list.sort((a, b) => a.sortKey - b.sortKey);
    return list.slice(0, 3);
    // Intentionally re-uses isInactiveCard via cardLookups — eslint disable not needed
  }, [walletCards, cardLookups, walletDisplayNames]); // eslint-disable-line react-hooks/exhaustive-deps

  const nextRenewal = upcomingRenewals[0];

  // Reminders — rotating category cards: surface this quarter's bonus categories
  const reminders = useMemo(() => {
    type Reminder = {
      key: string;
      cardName: string;
      image?: string;
      rate: number;
      unit: string;
      period: string;
      categories: string[];
    };
    const list: Reminder[] = [];
    for (const wc of walletCards) {
      if (isInactiveCard(wc.card_name)) continue;
      const card = cardLookups.byName.get(wc.card_name);
      if (!card?.rewards) continue;
      for (const r of card.rewards) {
        if (r.mode !== 'quarterly_rotating') continue;
        if (!r.current_categories?.length) continue;
        // Don't remind with last quarter's categories if the YAML hasn't
        // been rolled over yet.
        if (isStaleRotation(r)) continue;
        const cats = r.current_categories.map((c) => {
          const id = typeof c === 'string' ? c : c.category;
          const slotNote = typeof c === 'string' ? undefined : c.note;
          return slotNote ?? categoryLabels[id] ?? id;
        });
        list.push({
          key: `${wc.id}-${r.category}`,
          cardName: walletDisplayNames.get(wc.id) ?? wc.card_name,
          image: wc.card_image_link,
          rate: r.value,
          unit: r.unit,
          period: r.current_period ?? '',
          categories: cats,
        });
      }
    }
    return list;
  }, [walletCards, cardLookups, walletDisplayNames]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    Promise.all([getAllCards(), getNews().catch(() => [])])
      .then(([cards, news]) => { setAllCards(cards); setNewsItems(news); })
      .catch(err => console.error("Error loading public data:", err));
  }, []);

  useEffect(() => {
    if (!authState.isLoading && !authState.isAuthenticated) {
      router.replace("/login");
      return;
    }

    if (authState.isAuthenticated) {
      loadData();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authState.isAuthenticated, authState.isLoading, router]);

  const loadData = async () => {
    const token = await getToken();
    if (!token) {
      console.error("No auth token available");
      return;
    }

    const loadWallet = async () => {
      try { setWalletCards(await getWallet(token) || []); } catch (e) { console.error("Wallet error:", e); setWalletCards([]); }
      setWalletLoaded(true);
    };
    const loadWalletEvents = async () => {
      try { setWalletEvents(await getWalletEvents(token) || []); } catch (e) { console.error("Wallet events error:", e); setWalletEvents([]); }
    };
    const loadRecords = async () => {
      try { setRecords(await getRecords(token) || []); } catch (e) { console.error("Records error:", e); setRecords([]); }
      setRecordsLoaded(true);
    };
    const loadReferrals = async () => {
      try {
        const r = await getReferrals(token);
        setReferrals(Array.isArray(r) && r.length >= 1 ? (r[0] || []) : []);
      } catch (e) { console.error("Referrals error:", e); setReferrals([]); }
      setReferralsLoaded(true);
    };

    loadWallet(); loadWalletEvents(); loadRecords(); loadReferrals();
  };

  const handleEditRecord = (recordId: number) => {
    const rec = records.find((r) => r.record_id === recordId);
    if (rec) setEditingRecord(rec);
  };

  const handleDeleteRecord = async (recordId: number) => {
    if (!confirm("Delete this data point?")) return;
    setDeletingRecordId(recordId);
    try {
      const token = await getToken();
      if (!token) return;
      await deleteRecord(recordId, token);
      const deleted = records.find(r => r.record_id === recordId);
      posthog.capture("record_deleted", { card_name: deleted?.card_name });
      setRecords(records.filter(r => r.record_id !== recordId));
    } catch (e) {
      console.error("Error deleting record:", e);
      alert("Failed to delete data point. Please try again.");
    } finally { setDeletingRecordId(null); }
  };

  const handleArchiveReferral = async (referralId: number) => {
    if (!confirm("Archive this referral?")) return;
    setArchivingReferralId(referralId);
    try {
      const token = await getToken();
      if (!token) return;
      await archiveReferral(referralId, token);
      const archived = referrals.find(r => r.referral_id === referralId);
      posthog.capture("referral_archived", { card_name: archived?.card_name });
      setReferrals(referrals.filter(r => r.referral_id !== referralId));
    } catch (e) {
      console.error("Error archiving referral:", e);
      alert("Failed to archive referral. Please try again.");
    } finally { setArchivingReferralId(null); }
  };

  // Dismiss the expired-link warning for a card without submitting a
  // replacement. The server rewrites the archive reason (`auto:` ->
  // `dismissed-auto:`) on every auto-archived link for the card; the local
  // state mirrors that so the banner row and chip disappear immediately.
  const handleDismissExpiredWarning = async (cardId: string) => {
    setDismissingCardId(cardId);
    try {
      const token = await getToken();
      if (!token) return;
      await dismissExpiredReferralWarning(cardId, token);
      const dismissed = referrals.find(r => String(r.card_id) === cardId && isAutoArchivedReferral(r));
      posthog.capture("referral_expired_warning_dismissed", { card_name: dismissed?.card_name });
      setReferrals(referrals.map(r =>
        String(r.card_id) === cardId && isAutoArchivedReferral(r)
          ? { ...r, archived_reason: `dismissed-${r.archived_reason}` }
          : r
      ));
    } catch (e) {
      console.error("Error dismissing expired referral warning:", e);
      alert("Failed to dismiss the warning. Please try again.");
    } finally { setDismissingCardId(null); }
  };

  const handleDeleteAccount = async () => {
    if (deleteConfirmText !== 'DELETE') return;
    setDeletingAccount(true);
    try {
      const token = await getToken();
      if (!token) { alert("No auth token available"); return; }
      await deleteAccount(token);
      posthog.capture("account_deleted");
      alert("Your account has been deleted. Thank you for contributing to CreditOdds.");
      await logout();
      router.push("/");
    } catch (error) {
      console.error("Error deleting account:", error);
      alert(error instanceof Error ? error.message : "Failed to delete account. Please try again.");
    } finally {
      setDeletingAccount(false);
      setConfirmingDelete(false);
      setDeleteConfirmText('');
    }
  };

  if (authState.isLoading) return <ProfileSkeleton />;
  if (!authState.isAuthenticated) return null;

  const displayName = authState.user?.displayName || authState.user?.email?.split('@')[0] || 'there';
  const handle = authState.user?.email?.split('@')[0] || '';
  const activeReferralsCount = referrals.filter(r => !r.archived_at).length;
  // Referrals that the referral validator auto-archived. We want the
  // referrals tab to surface a "needs attention" cue in its label so
  // users notice without having to click in. Counted per card so the badge
  // matches the number of rows in the expired-links banner.
  const expiredReferralsCount = groupUnreplacedAutoArchivedByCard(referrals).length;
  const visibleWalletCards = activeWalletCards;

  const tabs: { key: TabKey; num: string; label: string; count: string; badge?: number }[] = [
    { key: 'cards', num: '01', label: 'Cards', count: walletCards.length ? `${walletCards.length} cards` : '' },
    { key: 'rewards', num: '02', label: 'Earn', count: '' },
    { key: 'benefits', num: '03', label: 'Benefits', count: '' },
    { key: 'applications', num: '04', label: 'Applications', count: records.length ? `${records.length} data point${records.length === 1 ? '' : 's'}` : '' },
    { key: 'referrals', num: '05', label: 'Referrals',
      count: activeReferralsCount ? `${activeReferralsCount} link${activeReferralsCount === 1 ? '' : 's'}` : '',
      badge: expiredReferralsCount },
    { key: 'settings', num: '06', label: 'Settings', count: '' },
  ];

  return (
    <div className="landing-v2 profile-v2" data-tab={activeTab}>
      {/* Terminal strip — dark bar with breadcrumb + status */}
      <div className="cj-terminal">
        <nav className="cj-crumbs" aria-label="Breadcrumb">
          <span className="cj-crumb cj-crumb-current">Profile</span>
        </nav>
        <span className="cj-spacer" />
        <div className="cj-term-actions">
          <span>
            <span className="cj-status-dot" />
            verified{authState.user?.email ? ` · ${authState.user.email}` : ''}
          </span>
        </div>
      </div>

      <div className="cj-layout">
        <main className="cj-main">
          {/* Snapshot — welcome row + 5-cell stat readoff. Desktop: visible on
              every tab. Mobile: hidden via CSS — the Cards-tab dark Wallet hero
              below replaces it on mobile. */}
          <div className="cj-snapshot">
            <div className="cj-snapshot-row">
              <h1 className="cj-snapshot-h1">
                Welcome back, <em>{displayName}.</em>
              </h1>
              {handle && (
                <div className="cj-snapshot-meta">@{handle}</div>
              )}
            </div>

            <div className="cj-readoff">
              <div className="cj-readoff-cell">
                <div className="cj-readoff-k">Active cards</div>
                <div className="cj-readoff-v">{walletCards.length - inactiveCount}</div>
                <div className="cj-readoff-foot">
                  {inactiveCount > 0 ? `+${inactiveCount} archived` : 'in wallet'}
                </div>
              </div>
              <div className="cj-readoff-cell">
                <div className="cj-readoff-k">Annual fees</div>
                <div className={"cj-readoff-v " + (totalAnnualFees > 0 ? "cj-warn" : "")}>
                  ${totalAnnualFees.toLocaleString()}
                </div>
                <div className="cj-readoff-foot">per year</div>
              </div>
              <div className="cj-readoff-cell">
                <div className="cj-readoff-k">Annual credits</div>
                <div className="cj-readoff-v cj-accent">
                  ${annualCreditsTotals.total.toLocaleString()}
                </div>
                <div className="cj-readoff-foot">
                  {annualCreditsTotals.cardsWithCredits > 0
                    ? `across ${annualCreditsTotals.cardsWithCredits} card${annualCreditsTotals.cardsWithCredits === 1 ? '' : 's'}`
                    : 'no credits yet'}
                </div>
              </div>
              <div className="cj-readoff-cell cj-readoff-bonus">
                <div className="cj-readoff-k">Next renewal</div>
                <div className="cj-readoff-v">
                  {nextRenewal ? `${nextRenewal.renewal.split(' ')[0]} '${nextRenewal.renewal.split(' ')[1].slice(2)}` : '—'}
                </div>
                <div className="cj-readoff-foot">
                  {nextRenewal ? `${nextRenewal.name.replace(/ Card$/, '')} · $${nextRenewal.fee}` : 'no fee renewals'}
                </div>
              </div>
              <div className="cj-readoff-cell">
                <div className="cj-readoff-k">Data points</div>
                <div className="cj-readoff-v">{records.length}</div>
                <div className="cj-readoff-foot">
                  {(() => {
                    const approved = records.filter(r => r.result).length;
                    const denied = records.length - approved;
                    return records.length ? `${approved} approved · ${denied} denied` : 'submit a data point';
                  })()}
                </div>
              </div>
            </div>
          </div>

          {/* Mobile-only (Variant B · App Tabs) Cards-tab hero — dark Wallet card +
              3-cell snap pills. Hidden ≥641px; the editorial cj-snapshot above takes over. */}
          {activeTab === 'cards' && (
            <div className="cj-mob-cards-hero">
              <div className="cj-mob-wallet">
                <div className="cj-mob-wallet-k">Wallet</div>
                <div className="cj-mob-wallet-actions">
                  <button type="button" className="cj-mob-wallet-btn" onClick={() => setShowWalletModal(true)}>
                    + add a card
                  </button>
                  <button
                    type="button"
                    className="cj-mob-wallet-btn outline"
                    onClick={() => setShowRecordCardPicker(true)}
                  >
                    submit a data point
                  </button>
                </div>
              </div>
              <div className="cj-mob-snap">
                <div className="cj-mob-snap-cell">
                  <div className="cj-mob-snap-k">Active</div>
                  <div className="cj-mob-snap-v">{walletCards.length - inactiveCount}</div>
                </div>
                <div className="cj-mob-snap-cell">
                  <div className="cj-mob-snap-k">Annual fees</div>
                  <div className={'cj-mob-snap-v' + (totalAnnualFees > 0 ? ' warn' : '')}>
                    ${totalAnnualFees.toLocaleString()}
                  </div>
                </div>
                <div className="cj-mob-snap-cell">
                  <div className="cj-mob-snap-k">Credits</div>
                  <div className="cj-mob-snap-v accent">
                    {annualCreditsTotals.total >= 1000
                      ? `$${(annualCreditsTotals.total / 1000).toFixed(1)}k`
                      : `$${annualCreditsTotals.total}`}
                  </div>
                </div>
              </div>
              <div className="cj-mob-section-h">
                <h2>Cards held</h2>
              </div>
            </div>
          )}

          {/* Tab row */}
          <div className="cj-main-tabs">
            {tabs.map((it) => (
              <button
                key={it.key}
                type="button"
                className={'cj-main-tab' + (activeTab === it.key ? ' active' : '')}
                onClick={() => setActiveTab(it.key)}
              >
                <span className="cj-main-tab-num">{it.num}</span>
                {it.label}
                {it.count && <span className="cj-main-tab-count">· {it.count}</span>}
                {it.badge ? (
                  <span
                    className="cj-main-tab-chip"
                    title={`${it.badge} expired link${it.badge === 1 ? '' : 's'} need${it.badge === 1 ? 's' : ''} attention`}
                    aria-label={`${it.badge} need${it.badge === 1 ? 's' : ''} attention`}
                  >
                    {it.badge}
                  </span>
                ) : null}
              </button>
            ))}
          </div>

          <div className="cj-main-content">
            {activeTab === 'cards' && (
              <CardsTab
                walletLoaded={walletLoaded}
                walletCards={walletCards}
                visibleWalletCards={visibleWalletCards}
                walletDisplayNames={walletDisplayNames}
                walletEvents={walletEvents}
                inactiveCount={inactiveCount}
                showArchived={showArchived}
                setShowArchived={setShowArchived}
                openWalletId={openWalletId}
                setOpenWalletId={setOpenWalletId}
                cardLookups={cardLookups}
                cardsWithRecords={cardsWithRecords}
                cardsWithActiveReferrals={cardsWithActiveReferrals}
                cardsWithSelectableRewards={cardsWithSelectableRewards}
                totalAnnualFees={totalAnnualFees}
                onAdd={() => setShowWalletModal(true)}
                onEdit={(c) => setEditingCard(c)}
                onPickCategories={(c) => setPickingCategoriesFor(c)}
                onSubmitRecord={(c) => setSubmitRecordCard(c)}
                onAddReferral={() => setShowReferralModal(true)}
                onReorder={handleReorderWallet}
              />
            )}

            {activeTab === 'rewards' && (
              !walletLoaded ? <LoadingPanel /> : (
                <section className="cj-section">
                  {/* Best Card Here is mobile-only — relies on geolocation
                      and the merchant-card layout doesn't fit a desktop column.
                      Desktop sees a banner pointing them to mobile. */}
                  <BestCardHere
                    walletCards={walletCards}
                    allCards={allCards}
                    onWalletRefresh={async () => {
                      const token = await getToken();
                      if (!token) return;
                      try {
                        setWalletCards((await getWallet(token)) || []);
                      } catch (e) {
                        console.error('Wallet refresh error:', e);
                      }
                    }}
                  />
                  <div className="cj-bch-desktop-banner" aria-hidden="false">
                    <span className="cj-bch-desktop-banner-icon" aria-hidden="true">
                      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M12 22s7-7 7-13a7 7 0 0 0-14 0c0 6 7 13 7 13z" />
                        <circle cx="12" cy="9" r="2.5" />
                      </svg>
                    </span>
                    <div className="cj-bch-desktop-banner-text">
                      <div className="cj-bch-desktop-banner-title">
                        Best card <em>here.</em> <span className="cj-bch-desktop-banner-pill">Beta · mobile</span>
                      </div>
                      <div className="cj-bch-desktop-banner-sub">
                        Wallet-aware merchant lookup. Open this page on your phone to see the best card to swipe at the businesses around you.
                      </div>
                    </div>
                  </div>
                  <div className="cj-walletwide-divider" style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 12,
                    margin: '36px 0 18px',
                  }}>
                    <span className="cj-walletwide-label" style={{
                      fontSize: 10.5,
                      color: 'var(--muted)',
                      textTransform: 'uppercase',
                      letterSpacing: '0.08em',
                      fontWeight: 600,
                    }}>
                      Wallet-wide
                    </span>
                    <span className="cj-walletwide-rule" style={{ flex: 1, height: 1, background: 'var(--line)' }} />
                  </div>
                  <BestCardByCategory walletCards={walletCards} allCards={allCards} />
                </section>
              )
            )}

            {activeTab === 'benefits' && (
              !walletLoaded ? <LoadingPanel /> :
              <WalletBenefits walletCards={walletCards} allCards={allCards} />
            )}

            {activeTab === 'applications' && (
              <ApplicationsTab
                recordsLoaded={recordsLoaded}
                walletLoaded={walletLoaded}
                records={records}
                walletCards={walletCards}
                applicationRules={applicationRules}
                cardsMissingDates={cardsMissingDates}
                onPickCard={() => setShowRecordCardPicker(true)}
                onDeleteRecord={handleDeleteRecord}
                onEditRecord={handleEditRecord}
                deletingRecordId={deletingRecordId}
              />
            )}

            {activeTab === 'referrals' && (
              <ReferralsTab
                referralsLoaded={referralsLoaded}
                referrals={referrals}
                eligibleReferralCards={eligibleReferralCards}
                onAddReferral={() => { setReplacementForCardId(null); setShowReferralModal(true); }}
                onReplace={(cardId) => { setReplacementForCardId(cardId); setShowReferralModal(true); }}
                onArchive={handleArchiveReferral}
                archivingReferralId={archivingReferralId}
                onDismiss={handleDismissExpiredWarning}
                dismissingCardId={dismissingCardId}
              />
            )}

            {activeTab === 'settings' && (
              <SettingsTab
                email={authState.user?.email}
                handle={handle}
                confirmingDelete={confirmingDelete}
                setConfirmingDelete={setConfirmingDelete}
                deleteConfirmText={deleteConfirmText}
                setDeleteConfirmText={setDeleteConfirmText}
                deletingAccount={deletingAccount}
                onDeleteAccount={handleDeleteAccount}
                onLogout={() => {
                  posthog.capture("user_signed_out");
                  logout().then(() => router.push("/"));
                }}
              />
            )}

            {/* Mobile-only: News tab (Variant B) — wallet-filtered news with chip filters */}
            {activeTab === 'news' && (
              <MobileNewsView
                relevantNews={relevantNews}
                walletCardsCount={walletCards.length}
              />
            )}

            {/* Mobile-only: More tab (Variant B) — stacks Applications + Referrals + Settings */}
            {activeTab === 'more' && (
              <section className="cj-section cj-mob-more">
                <div className="cj-mob-more-h">Applications</div>
                <ApplicationsTab
                  recordsLoaded={recordsLoaded}
                  walletLoaded={walletLoaded}
                  records={records}
                  walletCards={walletCards}
                  applicationRules={applicationRules}
                  cardsMissingDates={cardsMissingDates}
                  onPickCard={() => setShowRecordCardPicker(true)}
                  onDeleteRecord={handleDeleteRecord}
                  onEditRecord={handleEditRecord}
                  deletingRecordId={deletingRecordId}
                />
                <div className="cj-mob-more-h">Referrals</div>
                <ReferralsTab
                  referralsLoaded={referralsLoaded}
                  referrals={referrals}
                  eligibleReferralCards={eligibleReferralCards}
                  onAddReferral={() => { setReplacementForCardId(null); setShowReferralModal(true); }}
                  onReplace={(cardId) => { setReplacementForCardId(cardId); setShowReferralModal(true); }}
                  onArchive={handleArchiveReferral}
                  archivingReferralId={archivingReferralId}
                  onDismiss={handleDismissExpiredWarning}
                  dismissingCardId={dismissingCardId}
                />
                <div className="cj-mob-more-h">Account</div>
                <SettingsTab
                  email={authState.user?.email}
                  handle={handle}
                  confirmingDelete={confirmingDelete}
                  setConfirmingDelete={setConfirmingDelete}
                  deleteConfirmText={deleteConfirmText}
                  setDeleteConfirmText={setDeleteConfirmText}
                  deletingAccount={deletingAccount}
                  onDeleteAccount={handleDeleteAccount}
                  onLogout={() => {
                    posthog.capture("user_signed_out");
                    logout().then(() => router.push("/"));
                  }}
                />
              </section>
            )}
          </div>
        </main>

        <aside className="cj-rail">
          <div className="cj-apply">
            <div className="cj-apply-k">Wallet</div>
            <button type="button" className="cj-apply-btn" onClick={() => setShowWalletModal(true)}>
              + add a card
            </button>
            <button
              type="button"
              className="cj-apply-btn-outline"
              onClick={() => setShowRecordCardPicker(true)}
            >
              submit a data point
            </button>
          </div>

          {reminders.length > 0 && (
            <div className="cj-rail-block cj-rail-block-reminders">
              <div className="cj-rail-label">Reminders</div>
              <ul className="cj-rail-list">
                {reminders.map((r) => (
                  <li key={r.key} className="cj-rail-row">
                    <div className="cj-rail-row-meta cj-rail-row-meta--card">
                      {r.period && <span className="cj-rail-row-date">{r.period}</span>}
                      <RailCard name={r.cardName.replace(/ Card$/, '')} image={r.image} className="cj-rail-row-field" />
                    </div>
                    <div className="cj-rail-row-detail">
                      {r.rate}{r.unit === 'percent' ? '%' : 'x'} on {r.categories.join(' & ')}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {upcomingRenewals.length > 0 && (
            <div className="cj-rail-block cj-rail-block-renewals">
              <div className="cj-rail-label">Upcoming renewals</div>
              <ul className="cj-rail-list">
                {upcomingRenewals.map((r) => (
                  <li key={r.name} className="cj-rail-row">
                    <div className="cj-rail-row-meta cj-rail-row-meta--card">
                      <span className="cj-rail-row-date">{r.renewal.split(' ')[0]} &apos;{r.renewal.split(' ')[1].slice(2)}</span>
                      <RailCard name={r.name.replace(/ Card$/, '')} image={r.image} className="cj-rail-row-field" />
                    </div>
                    <div className="cj-rail-row-detail">
                      ${r.fee.toLocaleString()} · in {r.daysOut} day{r.daysOut === 1 ? '' : 's'}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="cj-rail-block cj-rail-block-news">
            <div className="cj-rail-label">News for you</div>
            {relevantNews.length > 0 ? (
              <ul className="cj-rail-list">
                {relevantNews.slice(0, 5).map((n) => {
                  const firstCard = getNewsCards(n)[0];
                  return (
                  <li key={n.id} className="cj-rail-row">
                    <div className="cj-rail-row-meta">
                      <span className="cj-rail-row-date">
                        {new Date(n.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}
                      </span>
                      {n.tags?.[0] && (
                        <span className={`cj-news-tag cj-news-tag--${n.tags[0]}`}>
                          {(tagLabels[n.tags[0]] || n.tags[0]).replace(/^[^\w]+\s*/, '').toLowerCase()}
                        </span>
                      )}
                    </div>
                    <Link href={`/news/${n.id}`} className="cj-rail-row-link">{n.title}</Link>
                    {firstCard && (
                      <RailCard name={firstCard.name} image={firstCard.image ?? undefined} className="cj-rail-row-detail" />
                    )}
                  </li>
                  );
                })}
              </ul>
            ) : (
              <div className="cj-rail-row-detail" style={{ paddingTop: 6 }}>
                {walletCards.length === 0
                  ? 'add cards to see news for them'
                  : 'no recent news for your cards'}
              </div>
            )}
          </div>

          <Link href="/news" className="cj-rail-cta cj-rail-cta-news">view all news</Link>
        </aside>
      </div>

      {/* Mobile bottom tab bar — Variant B (App Tabs). Hidden ≥641px via CSS. */}
      <MobileTabBar activeTab={activeTab} onSelect={setActiveTab} needsAttention={expiredReferralsCount > 0} />

      <V2Footer />

      {/* Modals */}
      <ReferralModal
        show={showReferralModal}
        handleClose={() => { setShowReferralModal(false); setReplacementForCardId(null); }}
        openReferrals={eligibleReferralCards}
        preselectCardId={replacementForCardId}
        onSuccess={loadData}
      />
      <AddToWalletModal
        show={showWalletModal}
        onClose={() => setShowWalletModal(false)}
        onSuccess={loadData}
        existingCardIds={walletCards.map(c => c.card_id)}
      />
      <EditWalletCardModal
        show={!!editingCard}
        card={editingCard}
        cardSlug={editingCard ? allCards.find(c => c.card_name === editingCard.card_name)?.slug : undefined}
        annualFee={editingCard ? (cardLookups.byName.get(editingCard.card_name)?.annual_fee ?? 0) : 0}
        displayName={editingCard ? walletDisplayNames.get(editingCard.id) : undefined}
        lastProductChange={editingCard ? (walletEvents.find(e => e.user_card_id === editingCard.id) ?? null) : null}
        onClose={() => setEditingCard(null)}
        onSuccess={loadData}
        onRequestProductChange={editingCard ? () => {
          const current = editingCard;
          setEditingCard(null);
          setProductChangingCard(current);
        } : undefined}
        onRequestCloseCard={editingCard ? () => {
          const current = editingCard;
          setEditingCard(null);
          setClosingCard(current);
        } : undefined}
      />
      <ProductChangeModal
        show={!!productChangingCard}
        card={productChangingCard}
        onClose={() => setProductChangingCard(null)}
        onSuccess={loadData}
      />
      <CloseCardModal
        show={!!closingCard}
        card={closingCard}
        displayName={closingCard ? walletDisplayNames.get(closingCard.id) : undefined}
        onClose={() => setClosingCard(null)}
        onSuccess={loadData}
      />
      <SelectCategoriesModal
        show={!!pickingCategoriesFor}
        walletCard={pickingCategoriesFor}
        card={pickingCategoriesFor ? cardLookups.byName.get(pickingCategoriesFor.card_name) ?? null : null}
        onClose={() => setPickingCategoriesFor(null)}
        onSuccess={loadData}
      />
      <SubmitRecordCardPicker
        show={showRecordCardPicker}
        onClose={() => setShowRecordCardPicker(false)}
        cards={allCards}
        recordedCardNames={cardsWithRecords}
        walletCardNames={new Set(walletCards.map((w) => w.card_name))}
        onSelectCard={(card) => setSubmitRecordCard(card)}
      />
      {submitRecordCard && (
        <SubmitRecordModal
          show={!!submitRecordCard}
          handleClose={() => setSubmitRecordCard(null)}
          card={submitRecordCard}
          onSuccess={loadData}
        />
      )}
      {editingRecord && (
        <SubmitRecordModal
          show={!!editingRecord}
          handleClose={() => setEditingRecord(null)}
          card={{
            card_id: editingRecord.card_id,
            card_name: editingRecord.card_name,
            card_image_link: editingRecord.card_image_link,
          }}
          editRecord={{
            record_id: editingRecord.record_id,
            credit_score: editingRecord.credit_score,
            credit_score_source: editingRecord.credit_score_source,
            listed_income: editingRecord.listed_income,
            date_applied: editingRecord.date_applied,
            length_credit: editingRecord.length_credit,
            bank_customer: editingRecord.bank_customer,
            result: editingRecord.result,
            starting_credit_limit: editingRecord.starting_credit_limit,
            reason_denied: editingRecord.reason_denied,
            inquiries_3: editingRecord.inquiries_3,
            inquiries_12: editingRecord.inquiries_12,
            inquiries_24: editingRecord.inquiries_24,
          }}
          onSuccess={loadData}
        />
      )}
    </div>
  );
}

function LoadingPanel() {
  return <ProfileLoader />;
}

/* ========== Cards tab ========== */
interface CardsTabProps {
  walletLoaded: boolean;
  walletCards: WalletCard[];
  visibleWalletCards: WalletCard[];
  walletDisplayNames: Map<number, string>;
  walletEvents: WalletCardEvent[];
  inactiveCount: number;
  showArchived: boolean;
  setShowArchived: (v: boolean) => void;
  openWalletId: number | null;
  setOpenWalletId: (v: number | null) => void;
  cardLookups: ReturnType<typeof createCardLookups>;
  cardsWithRecords: Set<string>;
  cardsWithActiveReferrals: Set<string>;
  cardsWithSelectableRewards: Set<string>;
  totalAnnualFees: number;
  onAdd: () => void;
  onEdit: (c: WalletCard) => void;
  onPickCategories: (c: WalletCard) => void;
  onSubmitRecord: (c: WalletCard) => void;
  onAddReferral: () => void;
  onReorder: (sourceId: number, targetId: number) => void;
}

function CardsTab(props: CardsTabProps) {
  const {
    walletLoaded, walletCards, visibleWalletCards, walletDisplayNames, walletEvents, inactiveCount, showArchived, setShowArchived,
    openWalletId, setOpenWalletId, cardLookups, cardsWithRecords, cardsWithActiveReferrals, cardsWithSelectableRewards,
    totalAnnualFees, onAdd, onEdit, onPickCategories, onSubmitRecord, onAddReferral, onReorder,
  } = props;
  const [dragId, setDragId] = useState<number | null>(null);
  const [dragOverId, setDragOverId] = useState<number | null>(null);
  const [view, setView] = useState<'cards' | 'log'>('cards');

  if (!walletLoaded) return <LoadingPanel />;

  if (walletCards.length === 0) {
    return (
      <div className="cj-verdict">
        <b>No cards in your wallet yet.</b> Add the credit cards you own to track fees, renewals, and benefits.
        <div style={{ marginTop: 12 }}>
          <button type="button" className="cj-inline-cta" onClick={onAdd}>+ add a card</button>
        </div>
      </div>
    );
  }

  const activeCount = walletCards.length - inactiveCount;

  return (
    <section className="cj-section">
      <div className="cj-wallet-toolbar">
        <div className="cj-table-label">
          {activeCount} active{inactiveCount > 0 ? ` · ${inactiveCount} archived` : ''} · ${totalAnnualFees.toLocaleString()}/yr in fees
        </div>
        <span className="cj-wallet-toolbar-spacer" />
        {view === 'cards' && inactiveCount > 0 && (
          <button type="button" className="cj-archived-toggle" onClick={() => setShowArchived(!showArchived)}>
            {showArchived ? 'hide archived' : `show ${inactiveCount} archived`}
          </button>
        )}
        <button
          type="button"
          className="cj-archived-toggle"
          onClick={() => setView(view === 'cards' ? 'log' : 'cards')}
        >
          {view === 'cards' ? `change log${walletEvents.length > 0 ? ` (${walletEvents.length})` : ''}` : 'back to cards'}
        </button>
        {view === 'cards' && (
          <button type="button" className="cj-inline-cta" onClick={onAdd}>+ add a card</button>
        )}
      </div>

      {view === 'log' && (
        <div className="cj-wallet-tape">
          <div className="cj-wallet-head">
            <div></div>
            <div>Change</div>
            <div>Date</div>
            <div className="cj-tr">Reason</div>
            <div>Issuer</div>
            <div></div>
          </div>
          {walletEvents.length === 0 ? (
            <div style={{ padding: 24, fontSize: 13, color: 'var(--muted)' }}>
              Nothing recorded yet. When you convert a wallet card to another product from the same issuer, or close a card, it shows up here.
            </div>
          ) : (
            walletEvents.map((e) => {
              const isClosed = e.event_type === 'card_closed';
              const reasonLabel = e.reason === 'voluntary' ? 'you' : e.reason === 'forced' ? 'bank' : '—';
              const dateLabel = e.change_date ? e.change_date.slice(0, 10) : '';
              return (
                <div key={e.id} className="cj-wallet-crow" style={{ cursor: 'default' }}>
                  <span className="cj-cw-thumb">
                    <CardImage
                      cardImageLink={(isClosed ? e.old_card_image_link : e.new_card_image_link) || undefined}
                      alt={(isClosed ? e.old_card_name : e.new_card_name) || 'card'}
                      fill
                      sizes="36px"
                      className="object-contain"
                    />
                  </span>
                  <div className="cj-cw-name">
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {isClosed ? (
                        <>
                          {e.old_card_name || `#${e.old_card_id}`}
                          <span style={{ color: 'var(--muted)' }}> · closed</span>
                        </>
                      ) : (
                        <>
                          <span style={{ color: 'var(--muted)' }}>{e.old_card_name || `#${e.old_card_id}`}</span>
                          {' → '}
                          {e.new_card_name || `#${e.new_card_id}`}
                        </>
                      )}
                    </span>
                  </div>
                  <div className="cj-cw-renew">{dateLabel}</div>
                  <div className="cj-cw-fee cj-cw-zero" style={{ fontWeight: 500 }}>{reasonLabel}</div>
                  <div className="cj-cw-issuer">{e.bank || ''}</div>
                  <div />
                  {e.note && (
                    <div style={{ gridColumn: '2 / -1', marginTop: 4, fontSize: 11.5, color: 'var(--muted)', fontStyle: 'italic' }}>
                      “{e.note}”
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {view === 'cards' && (
      <div className="cj-wallet-tape">
        <div className="cj-wallet-head">
          <div></div>
          <div>Card</div>
          <div>Renewal</div>
          <div className="cj-tr">Fee</div>
          <div></div>
          <div></div>
        </div>
        {visibleWalletCards.map((c) => {
          const isOpen = openWalletId === c.id;
          const card = cardLookups.byName.get(c.card_name);
          const fee = card?.annual_fee ?? 0;
          const archived = card?.active === false;
          const renewal = formatRenewal(c.acquired_month, c.acquired_year);
          // No-fee cards don't renew — leave the cell blank (not even a dash)
          // so the column reads as "renewals only when there is one."
          const showRenewal = renewal && fee > 0;
          const renewalDisplay = showRenewal ? renewal.display : '';
          const acquiredLabel = (() => {
            if (!c.acquired_month && !c.acquired_year) return null;
            const m = c.acquired_month ? MONTHS_SHORT[c.acquired_month - 1] : '';
            return c.acquired_year ? `${m ? m + ' ' : ''}${c.acquired_year}` : m;
          })();
          const hasRecord = cardsWithRecords.has(c.card_name);
          const hasReferral = cardsWithActiveReferrals.has(c.card_name);
          const slug = card?.slug;

          const isDragging = dragId === c.id;
          const isDragTarget = dragOverId === c.id && dragId !== null && dragId !== c.id;
          return (
            <Fragment key={c.id}>
              <button
                type="button"
                className={
                  'cj-wallet-crow' +
                  (isOpen ? ' is-open' : '') +
                  (archived ? ' is-archived' : '') +
                  (isDragging ? ' is-dragging' : '') +
                  (isDragTarget ? ' is-drag-over' : '')
                }
                onClick={() => setOpenWalletId(isOpen ? null : c.id)}
                aria-expanded={isOpen}
                draggable
                onDragStart={(e) => {
                  setDragId(c.id);
                  e.dataTransfer.effectAllowed = 'move';
                  // Firefox needs setData to start a drag.
                  try { e.dataTransfer.setData('text/plain', String(c.id)); } catch {}
                }}
                onDragOver={(e) => {
                  if (dragId === null || dragId === c.id) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dragOverId !== c.id) setDragOverId(c.id);
                }}
                onDragLeave={() => {
                  if (dragOverId === c.id) setDragOverId(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragId !== null && dragId !== c.id) onReorder(dragId, c.id);
                  setDragId(null);
                  setDragOverId(null);
                }}
                onDragEnd={() => {
                  setDragId(null);
                  setDragOverId(null);
                }}
              >
                <span className="cj-cw-thumb">
                  <CardImage cardImageLink={c.card_image_link} alt={c.card_name} fill sizes="36px" className="object-contain" />
                </span>
                <div className="cj-cw-name">
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{walletDisplayNames.get(c.id) ?? c.card_name}</span>
                  <span className="cj-cw-marks">
                    {hasRecord && (
                      <span className="cj-cw-mark" title="data point submitted" aria-label="data point submitted">
                        <DocumentTextIcon style={{ width: 11, height: 11 }} />
                      </span>
                    )}
                    {hasReferral && (
                      <span className="cj-cw-mark" title="referral active" aria-label="referral active">
                        <LinkIcon style={{ width: 11, height: 11 }} />
                      </span>
                    )}
                  </span>
                </div>
                <div className="cj-cw-renew">{renewalDisplay}</div>
                <div className={'cj-cw-fee' + (fee === 0 ? ' cj-cw-zero' : '')}>
                  {fee === 0 ? '$0' : '$' + fee.toLocaleString()}
                </div>
                <div className="cj-cw-issuer">{c.bank}</div>
                <div className="cj-cw-caret">›</div>
              </button>
              {isOpen && (
                <div className="cj-wallet-detail">
                  <div className="cj-wd-row">
                    <div className="cj-wd-meta">
                      <div>
                        <div className="cj-wd-k">Issuer</div>
                        <div className="cj-wd-v">{c.bank}</div>
                      </div>
                      <div>
                        <div className="cj-wd-k">Opened</div>
                        <div className="cj-wd-v">{acquiredLabel || '—'}</div>
                      </div>
                      {showRenewal && (
                        <div>
                          <div className="cj-wd-k">Renewal</div>
                          <div className="cj-wd-v">{renewalDisplay}</div>
                        </div>
                      )}
                      <div>
                        <div className="cj-wd-k">Annual fee</div>
                        <div className="cj-wd-v">{fee === 0 ? '$0 · no fee' : '$' + fee.toLocaleString()}</div>
                      </div>
                    </div>
                    {typeof c.user_rating === 'number' && c.user_rating > 0 && (
                      <div className="cj-wd-rating" aria-label={`Your rating: ${c.user_rating} of 5`}>
                        <div className="cj-wd-k">Your rating</div>
                        <div className="cj-wd-stars">
                          {[1, 2, 3, 4, 5].map((s) => {
                            const filled = s <= (c.user_rating || 0);
                            return (
                              <svg
                                key={s}
                                viewBox="0 0 20 20"
                                fill={filled ? 'currentColor' : 'none'}
                                stroke="currentColor"
                                strokeWidth={filled ? '0' : '1.5'}
                                xmlns="http://www.w3.org/2000/svg"
                                className={'cj-wd-star' + (filled ? ' is-filled' : '')}
                                aria-hidden="true"
                              >
                                <path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z" />
                              </svg>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                  <div className="cj-wd-actions">
                    {slug && <Link href={`/card/${slug}`}>view card page →</Link>}
                    <button type="button" onClick={() => onEdit(c)}>edit</button>
                    {cardsWithSelectableRewards.has(c.card_name) && (
                      <button
                        type="button"
                        className={(c.selections && c.selections.length > 0) ? '' : 'cj-wd-cta'}
                        onClick={() => onPickCategories(c)}
                      >
                        {c.selections && c.selections.length > 0 ? 'edit picks' : '+ pick categories'}
                      </button>
                    )}
                    <button type="button" className="cj-wd-cta" onClick={() => onSubmitRecord(c)}>
                      {hasRecord ? '+ submit another data point' : '+ submit a data point'}
                    </button>
                    {hasRecord && <span className="cj-wd-done">✓ data point submitted</span>}
                    {!hasReferral && (
                      <button type="button" className="cj-wd-cta" onClick={onAddReferral}>
                        + add referral link
                      </button>
                    )}
                    {hasReferral && <span className="cj-wd-done">✓ referral link active</span>}
                  </div>
                </div>
              )}
            </Fragment>
          );
        })}
        {!showArchived && inactiveCount > 0 && (
          <div className="cj-wallet-arch-strip">
            <span>{inactiveCount} archived card{inactiveCount === 1 ? '' : 's'} hidden</span>
            <button type="button" className="cj-archived-toggle" onClick={() => setShowArchived(true)}>
              show archived →
            </button>
          </div>
        )}
      </div>
      )}
    </section>
  );
}

/* ========== Applications tab ========== */
interface ApplicationsTabProps {
  recordsLoaded: boolean;
  walletLoaded: boolean;
  records: RecordItem[];
  walletCards: WalletCard[];
  applicationRules: ReturnType<typeof calculateApplicationRules>;
  cardsMissingDates: number;
  onPickCard: () => void;
  onDeleteRecord: (id: number) => void;
  onEditRecord: (id: number) => void;
  deletingRecordId: number | null;
}

function ApplicationsTab(props: ApplicationsTabProps) {
  const { recordsLoaded, walletLoaded, records, walletCards, applicationRules, cardsMissingDates, onPickCard, onDeleteRecord, onEditRecord, deletingRecordId } = props;
  if (!recordsLoaded || !walletLoaded) return <LoadingPanel />;

  const approved = records.filter(r => r.result).length;
  const denied = records.length - approved;

  return (
    <section className="cj-section">
      {walletCards.length > 0 && (
        <>
          <div className="cj-table-label">Application rules</div>
          {cardsMissingDates > 0 && (
            <div className="cj-verdict" style={{ marginTop: 0, marginBottom: 16, background: '#fef9e8', borderLeftColor: '#a8792a', color: '#5c4318' }}>
              <ExclamationTriangleIcon style={{ width: 16, height: 16, display: 'inline', marginRight: 6, verticalAlign: '-3px' }} />
              <b style={{ color: '#a8792a' }}>{cardsMissingDates} card{cardsMissingDates === 1 ? '' : 's'} missing acquisition dates.</b>{' '}
              For accurate rule tracking, edit each card to add when you got it.
            </div>
          )}
          <div className="cj-rule-grid">
            {applicationRules.map((rule) => (
              <RuleProgressChart key={rule.ruleName} rule={rule} />
            ))}
          </div>
        </>
      )}

      {records.length > 0 ? (
        <>
          <div className="cj-table-label" style={walletCards.length > 0 ? { marginTop: 24 } : undefined}>Your applications, with the score and income at the time of each.</div>
          <div className="cj-tape cj-tape-records">
            <div className="cj-tape-head">
              <div>Applied</div>
              <div></div>
              <div>Card</div>
              <div className="cj-tape-res">Score</div>
              <div className="cj-tape-res">Income</div>
              <div className="cj-tape-res">Outcome</div>
              <div className="cj-tape-actions" aria-hidden="true"></div>
            </div>
            {records.map((r) => (
              <div key={r.record_id} className="cj-tape-row">
                <div className="cj-tape-when">
                  {new Date(r.date_applied || r.submit_datetime).toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' })}
                </div>
                <div>
                  <span className="cj-tape-thumb">
                    <CardImage cardImageLink={r.card_image_link} alt={r.card_name} fill sizes="36px" className="object-contain" />
                  </span>
                </div>
                <div className="cj-tape-event">
                  <span className="cj-tape-field">{r.card_name}</span>
                  <div className="cj-tape-detail cj-mob-only">
                    {new Date(r.date_applied || r.submit_datetime).toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' })}
                    {' · '}score {r.credit_score}
                    {' · '}${(r.listed_income / 1000).toFixed(0)}k
                  </div>
                </div>
                <div className="cj-tape-res">{r.credit_score}</div>
                <div className="cj-tape-res">${(r.listed_income / 1000).toFixed(0)}k</div>
                <div className="cj-tape-res">
                  <span className={'cj-pill ' + (r.result ? 'cj-pill-app' : 'cj-pill-den')}>
                    {r.result ? 'approved' : 'denied'}
                  </span>
                </div>
                <div className="cj-tape-actions">
                  <button
                    type="button"
                    onClick={() => onEditRecord(r.record_id)}
                    className="cj-tape-action-btn"
                    aria-label="Edit data point"
                    title="Edit data point"
                  >
                    <PencilIcon className="cj-tape-action-icon" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteRecord(r.record_id)}
                    disabled={deletingRecordId === r.record_id}
                    className="cj-tape-action-btn cj-tape-action-btn-danger"
                    aria-label="Delete data point"
                    title="Delete data point"
                  >
                    {deletingRecordId === r.record_id ? (
                      <span className="cj-tape-action-spinner">…</span>
                    ) : (
                      <TrashIcon className="cj-tape-action-icon" />
                    )}
                  </button>
                </div>
              </div>
            ))}
          </div>
          <div className="cj-verdict">
            <b>{records.length} data point{records.length === 1 ? '' : 's'}.</b> {approved} approved, {denied} denied.{' '}
            <>Submit a new data point for <button type="button" onClick={onPickCard} style={{ background: 'transparent', border: 0, padding: 0, color: 'var(--accent)', cursor: 'pointer', fontWeight: 600 }}>any card</button>, approved or denied.</>
          </div>
        </>
      ) : (
        <div className="cj-verdict">
          <b>No data points yet.</b>{' '}
          <button type="button" onClick={onPickCard} style={{ background: 'transparent', border: 0, padding: 0, color: 'var(--accent)', cursor: 'pointer', fontWeight: 600 }}>
            Submit a data point →
          </button>
        </div>
      )}
    </section>
  );
}

/* ========== Referrals tab ========== */
interface ReferralsTabProps {
  referralsLoaded: boolean;
  referrals: Referral[];
  eligibleReferralCards: ReturnType<typeof getEligibleReferralCards>;
  onAddReferral: () => void;
  onReplace: (cardId: string) => void;
  onArchive: (id: number) => void;
  archivingReferralId: number | null;
  onDismiss: (cardId: string) => void;
  dismissingCardId: string | null;
}

function ReferralsTab(props: ReferralsTabProps) {
  const { referralsLoaded, referrals, eligibleReferralCards, onAddReferral, onReplace, onArchive, archivingReferralId, onDismiss, dismissingCardId } = props;
  if (!referralsLoaded) return <LoadingPanel />;

  const active = referrals.filter(r => !r.archived_at);
  // Split archived referrals: auto = expired/unreachable detection by the
  // referral validator (need a replacement), manual = admin or user
  // archived (already shown as the existing yellow notice).
  const autoArchived = groupUnreplacedAutoArchivedByCard(referrals);
  const walletArchived = referrals.filter(isWalletArchivedReferral);
  const adminArchived = referrals.filter(r => r.archived_at && r.archived_reason && !isAutoArchivedReferral(r) && !isWalletArchivedReferral(r) && !isRejectedReferral(r));
  const removedCount = walletArchived.length + adminArchived.length;
  const eligibleCardIds = new Set(eligibleReferralCards.map(c => c.card_id));
  const totalImpressions = active.reduce((s, r) => s + (r.impressions ?? 0), 0);
  const totalClicks = active.reduce((s, r) => s + (r.clicks ?? 0), 0);
  const ctr = totalImpressions > 0 ? ((totalClicks / totalImpressions) * 100).toFixed(1) : '0.0';

  return (
    <section className="cj-section">
      <div className="cj-readoff" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
        <div className="cj-readoff-cell">
          <div className="cj-readoff-k">Active links</div>
          <div className="cj-readoff-v">{active.length}</div>
          <div className="cj-readoff-foot">
            {removedCount > 0 ? `${removedCount} removed` : 'submit more anytime'}
          </div>
        </div>
        <div className="cj-readoff-cell">
          <div className="cj-readoff-k">Impressions</div>
          <div className="cj-readoff-v">{totalImpressions.toLocaleString()}</div>
          <div className="cj-readoff-foot">all time</div>
        </div>
        <div className="cj-readoff-cell">
          <div className="cj-readoff-k">Clicks</div>
          <div className="cj-readoff-v">{totalClicks}</div>
          <div className="cj-readoff-foot">{ctr}% CTR</div>
        </div>
      </div>

      {autoArchived.length > 0 && (
        // Square corners on purpose: border-radius next to the left accent
        // bar rounds it into a "fingernail" shape.
        <div style={{ marginTop: 16, border: '1px solid var(--line-2)', borderLeft: '3px solid #a8792a', background: '#fef9e8', padding: '12px 14px' }}>
          <div style={{ fontSize: 13, fontWeight: 600, color: '#5c4318', marginBottom: 8 }}>
            {autoArchived.length === 1
              ? '1 referral link looks like it expired'
              : `${autoArchived.length} referral links look like they expired`}
          </div>
          <div style={{ fontSize: 12, color: '#5c4318', marginBottom: 10 }}>
            Our link check stopped serving {autoArchived.length === 1 ? 'this one' : 'these'} on card pages. Add a replacement to start collecting clicks again, or dismiss if you are done referring that card. The old stats below stay yours.
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {autoArchived.map((g) => {
              const r = g.latest;
              const cardIdStr = String(r.card_id);
              const eligible = eligibleCardIds.has(cardIdStr);
              const validatedDate = r.last_validated_at ? r.last_validated_at.slice(0, 10) : null;
              return (
                <div key={r.referral_id} style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10, paddingTop: 8, borderTop: '1px solid rgba(168, 121, 42, 0.18)' }}>
                  <span className="cj-tape-thumb" style={{ flexShrink: 0 }}>
                    <CardImage cardImageLink={r.card_image_link} alt={r.card_name} fill sizes="36px" className="object-contain" />
                  </span>
                  {/* flex-basis floor lets the two action buttons wrap to their
                      own line on narrow screens instead of crushing the text */}
                  <div style={{ minWidth: 0, flex: '1 1 180px' }}>
                    <div style={{ fontSize: 13, fontWeight: 500, color: '#2a2a2a' }}>{r.card_name}</div>
                    <div style={{ fontSize: 11, color: '#7a6035' }}>
                      flagged {validatedDate || 'recently'} · {g.impressions.toLocaleString()} impr · {g.clicks} click{g.clicks === 1 ? '' : 's'} {g.linkCount === 1 ? 'on the old link' : `across ${g.linkCount} expired links`}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="cj-inline-cta"
                    onClick={() => onReplace(cardIdStr)}
                    disabled={!eligible}
                    title={eligible ? '' : 'You no longer hold this card in your wallet or data points, so a new referral cannot be submitted.'}
                  >
                    {eligible ? 'add replacement' : 'card not held'}
                  </button>
                  <button
                    type="button"
                    className="cj-inline-cta-ghost"
                    onClick={() => onDismiss(cardIdStr)}
                    disabled={dismissingCardId === cardIdStr}
                    title="Hide this warning without adding a replacement. You can still add a new referral for this card anytime."
                  >
                    {dismissingCardId === cardIdStr ? 'dismissing…' : 'dismiss'}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="cj-wallet-toolbar" style={{ marginTop: 16 }}>
        <div className="cj-table-label">Your referral links</div>
        <span className="cj-wallet-toolbar-spacer" />
        {eligibleReferralCards.length > 0 && (
          <button type="button" className="cj-inline-cta" onClick={onAddReferral}>+ add a referral</button>
        )}
      </div>

      {active.length > 0 ? (
        <div className="cj-tape cj-tape-refs">
          <div className="cj-tape-head">
            <div></div>
            <div>Card</div>
            <div className="cj-tape-res">Impr.</div>
            <div className="cj-tape-res">Clicks</div>
            <div className="cj-tape-res">Status</div>
          </div>
          {active.map((r) => (
            <div key={r.referral_id} className="cj-tape-row">
              <div>
                <span className="cj-tape-thumb">
                  <CardImage cardImageLink={r.card_image_link} alt={r.card_name} fill sizes="36px" className="object-contain" />
                </span>
              </div>
              <div className="cj-tape-event">
                <span className="cj-tape-field">{r.card_name}</span>
                <div className="cj-tape-detail">
                  <a href={r.referral_link} target="_blank" rel="noreferrer" style={{ color: 'var(--muted)', textDecoration: 'underline', textDecorationColor: 'var(--line-2)' }}>
                    {r.referral_link.length > 40 ? r.referral_link.slice(0, 40) + '…' : r.referral_link}
                  </a>
                </div>
                <div className="cj-tape-detail cj-mob-only">
                  {(r.impressions ?? 0).toLocaleString()} impr · {r.clicks ?? 0} click{(r.clicks ?? 0) === 1 ? '' : 's'}
                </div>
              </div>
              <div className="cj-tape-res">{(r.impressions ?? 0).toLocaleString()}</div>
              <div className="cj-tape-res">{r.clicks ?? 0}</div>
              <div className="cj-tape-res" style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2 }}>
                <span className={'cj-pill ' + (r.admin_approved ? 'cj-pill-app' : 'cj-pill-pen')}>
                  {r.admin_approved ? 'active' : 'in review'}
                </span>
                <button
                  type="button"
                  onClick={() => onArchive(r.referral_id)}
                  disabled={archivingReferralId === r.referral_id}
                  style={{ fontSize: 10.5, color: 'var(--muted)', background: 'transparent', border: 0, cursor: 'pointer', padding: 0 }}
                >
                  {archivingReferralId === r.referral_id ? 'archiving…' : 'archive'}
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="cj-verdict">
          {eligibleReferralCards.length > 0
            ? <><b>No referrals yet.</b>{' '}
                <button type="button" onClick={onAddReferral} style={{ background: 'transparent', border: 0, padding: 0, color: 'var(--accent)', cursor: 'pointer', fontWeight: 600 }}>
                  Submit your first referral →
                </button>
              </>
            : <><b>No eligible cards yet.</b> Add a card to your wallet or submit a data point to add a referral link.</>}
        </div>
      )}

      {adminArchived.length > 0 && (
        <div className="cj-verdict" style={{ marginTop: 16, background: '#fef9e8', borderLeftColor: '#a8792a', color: '#5c4318' }}>
          <b style={{ color: '#a8792a' }}>
            {adminArchived.length === 1
              ? `Your referral for ${adminArchived[0].card_name} was removed`
              : `${adminArchived.length} referrals were removed`}
          </b>{' '}
          because the link{adminArchived.length === 1 ? ' was' : 's were'} no longer working. You can submit new ones anytime.
        </div>
      )}

      {walletArchived.length > 0 && (
        <div className="cj-verdict" style={{ marginTop: 16, background: '#fef9e8', borderLeftColor: '#a8792a', color: '#5c4318' }}>
          <b style={{ color: '#a8792a' }}>
            {walletArchived.length === 1
              ? `Your referral for ${walletArchived[0].card_name} was deactivated`
              : `${walletArchived.length} referrals were deactivated`}
          </b>{' '}
          when the associated card{walletArchived.length === 1 ? ' was' : 's were'} closed or removed from your wallet, so the link{walletArchived.length === 1 ? ' is' : 's are'} no longer circulating.
        </div>
      )}
    </section>
  );
}

/* ========== Settings tab ========== */
interface SettingsTabProps {
  email?: string | null;
  handle: string;
  confirmingDelete: boolean;
  setConfirmingDelete: (v: boolean) => void;
  deleteConfirmText: string;
  setDeleteConfirmText: (v: string) => void;
  deletingAccount: boolean;
  onDeleteAccount: () => void;
  onLogout: () => void;
}

function SettingsTab(props: SettingsTabProps) {
  const { email, handle, confirmingDelete, setConfirmingDelete, deleteConfirmText, setDeleteConfirmText, deletingAccount, onDeleteAccount, onLogout } = props;
  const { authState, getToken } = useAuth();
  const { settings, setAvatarSeed } = useUserSettings();
  const [pendingSeed, setPendingSeed] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Newsletter subscription, backed by Brevo via /newsletter-settings. The
  // row stays hidden until the status loads (and permanently when the
  // backend reports the integration as unavailable or the fetch fails).
  const [newsletter, setNewsletter] = useState<NewsletterSettings | null>(null);
  const [newsletterSaving, setNewsletterSaving] = useState(false);
  const [newsletterError, setNewsletterError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const token = await getToken();
        if (!token) return;
        const status = await getNewsletterSettings(token);
        if (!cancelled) setNewsletter(status);
      } catch {
        // Leave the row hidden when the status can't be loaded.
      }
    })();
    return () => { cancelled = true; };
  }, [getToken]);

  const handleNewsletterToggle = async () => {
    if (!newsletter?.available || newsletterSaving) return;
    setNewsletterSaving(true);
    setNewsletterError(null);
    try {
      const token = await getToken();
      if (!token) throw new Error('Not authenticated');
      const status = await updateNewsletterSettings(!newsletter.subscribed, token);
      setNewsletter(status);
    } catch {
      setNewsletterError('Could not update, try again');
    } finally {
      setNewsletterSaving(false);
    }
  };

  // Same flicker guard as the Navbar: hold until /user-settings resolves so
  // we don't render the UID-seeded fallback before the saved seed lands.
  const settingsLoaded = settings !== null;
  const savedSeed = settingsLoaded
    ? settings.avatar_seed ?? authState.user?.uid ?? authState.user?.email ?? null
    : null;
  const displayedSeed = pendingSeed ?? savedSeed;
  const hasPending = pendingSeed !== null;

  const generateSeed = () =>
    (typeof crypto !== 'undefined' && 'randomUUID' in crypto)
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  const handleReroll = () => {
    setSaveError(null);
    setPendingSeed(generateSeed());
  };

  const handleSave = async () => {
    if (pendingSeed === null) return;
    setSaveError(null);
    setIsSaving(true);
    try {
      await setAvatarSeed(pendingSeed);
      setPendingSeed(null);
    } catch {
      setSaveError('Could not save — try again');
    } finally {
      setIsSaving(false);
    }
  };

  const handleCancel = () => {
    setPendingSeed(null);
    setSaveError(null);
  };

  const rows = [
    { k: 'Email', v: email || '—' },
    { k: 'Username', v: handle ? `@${handle}` : '—' },
  ];

  return (
    <section className="cj-section">
      <div>
        <div className="cj-settings-list">
          <div className="cj-settings-k">Avatar</div>
          <div className="cj-settings-v" style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="cj-avatar-reroll"
              onClick={handleReroll}
              aria-label="Re-roll avatar"
              title="Re-roll"
              disabled={!settingsLoaded}
            >
              {settingsLoaded && (
                <span key={displayedSeed ?? 'guest'} className="cj-avatar-fade-in">
                  <UserAvatar seed={displayedSeed} size={48} />
                </span>
              )}
              <span className="cj-avatar-reroll-overlay">Re-roll</span>
            </button>
            {hasPending && (
              <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                preview — unsaved
              </span>
            )}
            {saveError && (
              <span style={{ fontSize: 11.5, color: 'var(--warn)' }}>{saveError}</span>
            )}
          </div>
          {hasPending ? (
            <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
              <button
                type="button"
                className="cj-settings-edit"
                onClick={handleSave}
                disabled={isSaving}
                style={{ opacity: isSaving ? 0.5 : 1, cursor: isSaving ? 'wait' : 'pointer' }}
              >
                {isSaving ? 'saving…' : 'save →'}
              </button>
              <button
                type="button"
                className="cj-settings-edit"
                onClick={handleCancel}
                disabled={isSaving}
                style={{ color: 'var(--muted)', opacity: isSaving ? 0.5 : 1, cursor: isSaving ? 'wait' : 'pointer' }}
              >
                cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="cj-settings-edit"
              onClick={handleReroll}
            >
              re-roll →
            </button>
          )}
        </div>
        {rows.map((r, i) => (
          <div key={i} className="cj-settings-list">
            <div className="cj-settings-k">{r.k}</div>
            <div className="cj-settings-v">{r.v}</div>
            <span style={{ fontSize: 11, color: 'var(--muted-2)' }}>{/* read-only */}</span>
          </div>
        ))}
        {newsletter?.available && (
          <div className="cj-settings-list">
            <div className="cj-settings-k">Newsletter</div>
            <div className="cj-settings-v">
              {newsletter.subscribed ? 'weekly card news in your inbox' : 'not subscribed'}
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              {newsletterError && (
                <span style={{ fontSize: 11.5, color: 'var(--warn)' }}>{newsletterError}</span>
              )}
              <button
                type="button"
                className="cj-settings-edit"
                onClick={handleNewsletterToggle}
                disabled={newsletterSaving}
                style={{ opacity: newsletterSaving ? 0.5 : 1, cursor: newsletterSaving ? 'wait' : 'pointer' }}
              >
                {newsletterSaving ? 'saving…' : newsletter.subscribed ? 'unsubscribe →' : 'subscribe →'}
              </button>
            </div>
          </div>
        )}
        <div className="cj-settings-list">
          <div className="cj-settings-k">Sign out</div>
          <div className="cj-settings-v">end this session</div>
          <button type="button" className="cj-settings-edit" onClick={onLogout}>sign out →</button>
        </div>
        <div className="cj-settings-list">
          <div className="cj-settings-k" style={{ color: 'var(--warn)' }}>Delete account</div>
          <div className="cj-settings-v" style={{ color: 'var(--warn)' }}>permanent · cannot be undone</div>
          {!confirmingDelete ? (
            <button
              type="button"
              className="cj-settings-edit"
              style={{ color: 'var(--warn)' }}
              onClick={() => setConfirmingDelete(true)}
            >
              <TrashIcon style={{ width: 11, height: 11, display: 'inline', marginRight: 4, verticalAlign: '-1px' }} />
              delete →
            </button>
          ) : (
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                type="text"
                value={deleteConfirmText}
                onChange={(e) => setDeleteConfirmText(e.target.value)}
                placeholder="type DELETE"
                style={{ width: 110, padding: '4px 8px', fontSize: 12, border: '1px solid var(--warn)', borderRadius: 3, fontFamily: 'inherit' }}
                autoFocus
              />
              <button
                type="button"
                onClick={onDeleteAccount}
                disabled={deleteConfirmText !== 'DELETE' || deletingAccount}
                style={{
                  fontSize: 11.5,
                  background: 'var(--warn)',
                  color: '#fff',
                  border: 0,
                  borderRadius: 3,
                  padding: '5px 10px',
                  cursor: 'pointer',
                  fontWeight: 600,
                  opacity: deleteConfirmText !== 'DELETE' || deletingAccount ? 0.5 : 1,
                }}
              >
                {deletingAccount ? 'deleting…' : 'confirm'}
              </button>
              <button
                type="button"
                onClick={() => { setConfirmingDelete(false); setDeleteConfirmText(''); }}
                style={{ fontSize: 11.5, background: 'transparent', border: '1px solid var(--line-2)', borderRadius: 3, padding: '5px 10px', cursor: 'pointer' }}
              >
                cancel
              </button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

/* ========== Mobile-only: News view (Variant B) — wallet-filtered news with chip filters ========== */
type NewsFilter = 'all' | NewsTag;

/** Small card art + card name, for the right-rail lists (reminders, renewals, news). */
function RailCard({ name, image, className }: { name: string; image?: string; className?: string }) {
  return (
    <span className={`cj-rail-card ${className ?? ''}`}>
      <span className="cj-rail-card-thumb">
        <CardImage cardImageLink={image} alt={name} fill sizes="28px" className="object-cover" />
      </span>
      <span className="cj-rail-card-name">{name}</span>
    </span>
  );
}

function MobileNewsView({ relevantNews, walletCardsCount }: { relevantNews: NewsItem[]; walletCardsCount: number }) {
  const [filter, setFilter] = useState<NewsFilter>('all');

  const filtered = useMemo(() => {
    if (filter === 'all') return relevantNews;
    return relevantNews.filter((n) => n.tags?.includes(filter));
  }, [relevantNews, filter]);

  const tagCount = (t: NewsTag) => relevantNews.filter((n) => n.tags?.includes(t)).length;
  const allChips: { key: NewsFilter; label: string }[] = [
    { key: 'all', label: `all · ${relevantNews.length}` },
    { key: 'fee-change', label: 'fee changes' },
    { key: 'benefit-change', label: 'benefit changes' },
    { key: 'bonus-change', label: 'bonus offers' },
    { key: 'new-card', label: 'new cards' },
    { key: 'limited-time', label: 'limited time' },
  ];
  const chips = allChips.filter((c) => c.key === 'all' || tagCount(c.key as NewsTag) > 0);

  return (
    <section className="cj-mob-news">
      <div className="cj-mob-news-hero">
        <div className="cj-mob-news-eyebrow">News · last 60 days</div>
        <h1 className="cj-mob-news-h">Filtered to <em>your wallet.</em></h1>
        <p className="cj-mob-news-sub">
          Devalues, benefit changes, and transfer-partner news for the {walletCardsCount} card{walletCardsCount === 1 ? '' : 's'} you carry —
          so you only see what matters.
        </p>
      </div>
      <div className="cj-mob-news-filter">
        {chips.map((c) => (
          <button
            key={c.key}
            type="button"
            className={'cj-mob-news-chip' + (filter === c.key ? ' active' : '')}
            onClick={() => setFilter(c.key)}
          >
            {c.label}
          </button>
        ))}
      </div>
      {filtered.length === 0 ? (
        <div className="cj-verdict" style={{ margin: '14px 18px' }}>
          {walletCardsCount === 0
            ? <><b>No cards in your wallet yet.</b> Add cards to see news for them.</>
            : <><b>No matching news.</b> Try a different filter.</>}
        </div>
      ) : (
        <div className="cj-mob-news-list">
          {filtered.map((n) => {
            const firstCard = getNewsCards(n)[0];
            return (
            <Link key={n.id} href={`/news/${n.id}`} className="cj-mob-news-row">
              <span className="cj-mob-news-thumb">
                <CardImage cardImageLink={firstCard?.image ?? undefined} alt={firstCard?.name || ''} fill sizes="48px" className="object-contain" />
              </span>
              <div>
                <div className="cj-mob-news-meta">
                  <span>{new Date(n.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}</span>
                  <span style={{ color: 'var(--muted-2)' }}>·</span>
                  {n.tags?.[0] && (
                    <span className={`cj-mob-news-tag cj-mob-news-tag--${n.tags[0]}`}>
                      {(tagLabels[n.tags[0]] || n.tags[0]).replace(/^[^\w]+\s*/, '').toLowerCase()}
                    </span>
                  )}
                </div>
                <div className="cj-mob-news-title">{n.title}</div>
                {firstCard && <div className="cj-mob-news-card">{firstCard.name}</div>}
              </div>
            </Link>
            );
          })}
        </div>
      )}
    </section>
  );
}

/* ========== Mobile-only: Bottom tab bar (Variant B · App Tabs) ========== */
function MobileTabBar({ activeTab, onSelect, needsAttention }: { activeTab: TabKey; onSelect: (k: TabKey) => void; needsAttention?: boolean }) {
  // Map the desktop's 6 tabs to the 5 in-profile mobile tabs:
  //   cards → cards | rewards → rewards | news → news (wallet-filtered) |
  //   benefits → benefits | applications/referrals/settings → more
  const mobileSelected: TabKey =
    (['applications', 'referrals', 'settings'] as TabKey[]).includes(activeTab) ? 'more' : activeTab;

  return (
    <nav className="cj-mob-tabbar" aria-label="Mobile navigation">
      <button
        type="button"
        className={'cj-mob-tab' + (mobileSelected === 'cards' ? ' active' : '')}
        onClick={() => onSelect('cards')}
      >
        <span className="cj-mob-tab-icon">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <rect x="2" y="6" width="20" height="13" rx="2" /><path d="M2 10h20" />
          </svg>
        </span>
        Cards
      </button>
      <button
        type="button"
        className={'cj-mob-tab' + (mobileSelected === 'rewards' ? ' active' : '')}
        onClick={() => onSelect('rewards')}
      >
        <span className="cj-mob-tab-icon">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="19" y1="5" x2="5" y2="19" />
            <circle cx="6.5" cy="6.5" r="2.5" />
            <circle cx="17.5" cy="17.5" r="2.5" />
          </svg>
        </span>
        Earn
        <span className="cj-mob-tab-beta" aria-hidden="true" />
      </button>
      <button
        type="button"
        className={'cj-mob-tab' + (mobileSelected === 'news' ? ' active' : '')}
        onClick={() => onSelect('news')}
      >
        <span className="cj-mob-tab-icon">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="4" width="18" height="16" rx="2" /><path d="M7 8h10M7 12h10M7 16h6" />
          </svg>
        </span>
        News
      </button>
      <button
        type="button"
        className={'cj-mob-tab' + (mobileSelected === 'benefits' ? ' active' : '')}
        onClick={() => onSelect('benefits')}
      >
        <span className="cj-mob-tab-icon">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="8" width="18" height="13" rx="1" /><path d="M3 12h18M12 8v13" />
          </svg>
        </span>
        Benefits
      </button>
      <button
        type="button"
        className={'cj-mob-tab' + (mobileSelected === 'more' ? ' active' : '')}
        onClick={() => onSelect('more')}
      >
        <span className="cj-mob-tab-icon">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="6" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="18" cy="12" r="1.5" />
          </svg>
        </span>
        More
        {/* Referrals live under More on mobile, so the needs-attention dot
            (expired referral links) surfaces here. */}
        {needsAttention && <span className="cj-mob-tab-alert" aria-hidden="true" />}
      </button>
    </nav>
  );
}
