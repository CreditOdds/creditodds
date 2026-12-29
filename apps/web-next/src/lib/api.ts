import { fetchWithRetry } from './fetchWithRetry';
import { getPublicCard } from './publicCardApi';

const API_BASE = process.env.NEXT_PUBLIC_API_BASE_URL || 'https://d2ojrhbh2dincr.cloudfront.net';

// Best-effort Firebase ID token grab for fire-and-forget click trackers.
// Returns null on the server, when Firebase isn't initialized, or when the
// user is signed out. Never throws — these endpoints accept anonymous calls,
// so the token is just a hint to the backend that this click belongs to a
// known uid (used for unique-click counting).
async function getAnonymousAuthToken(): Promise<string | null> {
  if (typeof window === 'undefined') return null;
  try {
    const { getFirebaseAuth } = await import('@/auth/firebase');
    const auth = getFirebaseAuth();
    const user = auth?.currentUser;
    if (!user) return null;
    return await user.getIdToken();
  } catch {
    return null;
  }
}

export interface CardReferral {
  referral_id: number;
  referral_link: string;
}

export interface RewardCategory {
  id: string;
  label: string;
}

export interface Reward {
  category: string;
  value: number;
  unit: string;
  note?: string;
  // ISO date (YYYY-MM-DD) a limited-time promo reward stops earning, e.g. the
  // Chase Lyft 5% through 2027-09-30. Rendered as a "Through <date>" badge.
  expires?: string;
  mode?: 'quarterly_rotating' | 'user_choice' | 'auto_top_spend';
  eligible_categories?: string[];
  choices?: number;
  // Active categories for the current rotating period. Each entry is either
  // a category id (e.g. "amazon") or an object with a category id plus a
  // slot-specific note (e.g. {category: "amazon", note: "Amazon.com"}).
  // Slot notes let us describe each Q-period category precisely instead of
  // forcing every slotted row to share the umbrella `note`.
  current_categories?: Array<string | { category: string; note?: string }>;
  current_period?: string;
  // Spend caps. When set, `value` is earned only on spend up to `spend_cap`
  // within `cap_period` (default 'annual'); spend above that earns
  // `rate_after_cap` (default 1, in the same unit). Example: Blue Business
  // Plus is `value: 2, unit: points_per_dollar, spend_cap: 50000`.
  spend_cap?: number;
  cap_period?: 'monthly' | 'quarterly' | 'semi_annual' | 'annual' | 'billing_cycle' | 'lifetime';
  rate_after_cap?: number;
  // Set true when this bonus is gated by a fixed merchant list described
  // in `note` rather than applying to the whole category. Used by store
  // pages to skip false-positive matches (e.g. Apple Card 3% online).
  merchant_specific?: boolean;
  // Explicit list of store slugs (from data/stores/) where this reward
  // applies. Use for co-brand cards whose category bonus is gated to the
  // brand: e.g. United Explorer's `category: airlines` reward is set
  // `merchant_gate: ["united-airlines"]` so the matcher doesn't surface
  // it as a 3x airlines pick at JetBlue or Delta. When set, this overrides
  // the general category match — the reward only earns at the listed
  // stores. Co-brand path (includeMerchantSpecific=true) still respects
  // it: the reward shows at the gated stores and nowhere else.
  merchant_gate?: string[];
}

export interface SignupBonus {
  value: number;
  type: string;
  // Some offers (e.g. Bilt Blue's $100 Bilt Cash) have no spend requirement.
  spend_requirement?: number;
  timeframe_months?: number;
  note?: string;
}

export interface IntroAPR {
  rate: number;
  months: number;
}

export interface RegularAPR {
  min: number;
  max: number;
}

export interface CardAPR {
  purchase_intro?: IntroAPR;
  balance_transfer_intro?: IntroAPR;
  regular?: RegularAPR;
}

export interface CardBenefit {
  name: string;
  value: number;
  // 'percent' marks a RATE rather than an amount (a 20% inflight rebate), so
  // formatBenefitValue reads `value` directly instead of amortizing it.
  value_unit?: 'usd' | 'points' | 'miles' | 'percent';
  description: string;
  frequency: 'monthly' | 'quarterly' | 'semi_annual' | 'annual' | 'multi_year' | 'ongoing';
  // For frequency: 'multi_year' — number of years between recurrences. Defaults
  // to 4 if missing (preserves legacy behavior). Use 5 for Global Entry / TSA
  // PreCheck (the actual renewal cycle), 2 for biennial perks, etc. Used by
  // amortizedAnnualValue() to compute the per-year contribution.
  frequency_years?: number;
  // OPTIONAL spendable-per-cycle override for sub-annual frequencies. The UI
  // headlines whichever cadence has the smallest spendable denomination, so a
  // user doesn't think they can spend the full annual total in a single cycle
  // (Amex Platinum Uber Cash is $200/yr but you can only spend $15/month).
  //
  // - When omitted, the headline is auto-derived as round(value / N), where N
  //   is 12/4/2 for monthly/quarterly/semi_annual. This is correct for benefits
  //   that distribute evenly (e.g. $300 Equinox = $25/mo).
  // - Set this when the per-cycle spend doesn't match value/N — e.g. $15/mo +
  //   $20 December (set value_per_cycle: 15), or "$12.95/mo + tax" Walmart+
  //   where value=155 (set value_per_cycle: 13).
  // The annual rollup (Total Annual Credits) still uses `value` unchanged.
  value_per_cycle?: number;
  category: 'dining' | 'dining_travel' | 'travel' | 'hotel' | 'entertainment' | 'shopping' | 'fitness' | 'lounge' | 'security' | 'gas' | 'streaming' | 'grocery' | 'rideshare' | 'car_rental' | 'other';
  enrollment_required?: boolean;
  // Store slugs (from data/stores/) this credit applies at. A statement credit
  // is a fixed capped dollar amount, not an earn rate, so it can't be honestly
  // ranked into the rate-sorted picks list. Instead, /best-card-for/<slug>
  // renders a dedicated "Statement credits" block listing every card whose
  // benefit `merchants` includes that store slug (e.g. the CSR StubHub credit
  // carries merchants: ["stubhub", "viagogo"]). build-cards validates each slug.
  merchants?: string[];
}

/**
 * A card a reader can still apply for, offered in place of one that went away.
 * Resolved at build time — by scripts/build-news.js for the news surface and
 * scripts/build-cards.js for the card-page surface. Both guarantee the slug
 * exists and is still accepting applications, so the frontend never has to
 * re-check. Self-contained on purpose: the image travels with its own slug and
 * name, so a card missing from the source data blanks only itself.
 */
export interface ReplacementCardInfo {
  slug: string;
  name: string;
  image: string | null;
  bank: string;
  annual_fee: number | null;
  /** One editorial line on why this card stands in for the one that went away. */
  reason?: string;
}

export interface Card {
  card_id: string | number;
  db_card_id?: number;
  card_name: string;
  previous_names?: string[];
  slug: string;
  bank: string;
  card_image_link?: string;
  accepting_applications: boolean;
  active?: boolean;
  approved_median_credit_score?: number;
  approved_median_income?: number;
  approved_median_length_credit?: string | number;
  approved_count?: number;
  rejected_count?: number;
  total_records?: number;
  release_date?: string;
  tags?: string[];
  category?: string;
  annual_fee?: number;
  annual_fee_intro?: { value: number; months: number };
  foreign_transaction_fee?: boolean;
  // Payment network. Undefined means unknown, not "runs on no network" — match
  // on an explicit value rather than treating absence as a default.
  network?: 'visa' | 'mastercard' | 'amex' | 'discover';
  apply_link?: string;
  special_apply_link?: string;
  affiliate_link?: string;
  card_referral_link?: string;
  referral_bonus?: string;
  referrals?: CardReferral[];
  reward_type?: 'cashback' | 'points' | 'miles';
  rewards?: Reward[];
  signup_bonus?: SignupBonus;
  apr?: CardAPR;
  benefits?: CardBenefit[];
  our_take?: string;
  /**
   * Populated by build-cards.js only on cards with accepting_applications:
   * false. Drives the "What to get instead" rail under the pulled-card banner.
   */
  replacement_cards_info?: ReplacementCardInfo[];
}

// GraphData is an array of series data
// Each chart has multiple series (e.g., approved and rejected)
// Each series is an array of [x, y] data points
export type GraphData = [number, number][][];

// Server-side fetch functions with ISR caching (5 minutes).
//
// In local dev, fall back to reading data/cards.json directly so YAML edits
// are visible without waiting for the build → S3 → CloudFront pipeline.
// (Mirrors the dev fallback pattern used in lib/news.ts.) The local file is
// produced by `npm run build:cards` and uses `image` where the API returns
// `card_image_link` — we remap so the rest of the app sees the API shape.
const isBrowser = typeof window !== 'undefined';

interface LocalCard extends Omit<Card, 'card_id' | 'card_name'> {
  image?: string;
  name?: string;
  card_id?: string | number;
  card_name?: string;
}

export async function getAllCards(signal?: AbortSignal): Promise<Card[]> {
  if (!isBrowser && process.env.NODE_ENV === 'production') {
    const fs = await import('fs/promises');
    const path = await import('path');
    return JSON.parse(await fs.readFile(path.join(process.cwd(), '.static-cache/cards.json'), 'utf8'));
  }
  if (!isBrowser && process.env.NODE_ENV === 'development') {
    try {
      const fs = await import('fs/promises');
      const path = await import('path');
      const filePath = path.join(process.cwd(), '..', '..', 'data', 'cards.json');
      const fileContent = await fs.readFile(filePath, 'utf8');
      const data = JSON.parse(fileContent) as { cards: LocalCard[] };
      return (data.cards || []).map(c => ({
        ...c,
        card_id: c.card_id ?? c.slug,
        card_name: c.card_name ?? c.name ?? '',
        card_image_link: c.card_image_link ?? c.image,
      })) as Card[];
    } catch {
      // Fall through to network fetch if local file isn't built yet.
    }
  }
  const res = await fetchWithRetry(`${API_BASE}/cards`, {
    signal, next: { revalidate: 300 },
  });
  if (!res.ok) throw new Error('Failed to fetch cards');
  return res.json();
}

export async function getCardsByBank(bankName: string): Promise<Card[]> {
  const allCards = await getAllCards();
  return allCards.filter(card => card.bank.toLowerCase() === bankName.toLowerCase());
}

export async function getAllBanks(): Promise<string[]> {
  const allCards = await getAllCards();
  const banks = new Set(allCards.map(card => card.bank));
  return Array.from(banks).sort();
}

// DB-only fields the local cards.json can't provide. When the dev fallback
// finds a card locally, we still fetch from the API and overlay just these,
// so /card/[slug] shows approval-odds and other DB-derived data in local dev.
const DB_ONLY_CARD_FIELDS = [
  'db_card_id',
  'approved_count',
  'rejected_count',
  'total_records',
  'approved_median_credit_score',
  'approved_median_income',
  'approved_median_length_credit',
  'referrals',
] as const satisfies readonly (keyof Card)[];

export async function getCard(cardName: string): Promise<Card> {
  // Dev fallback: mirror getAllCards so YAML edits show on /card/[slug] without
  // waiting for build → S3 → CloudFront → DB-sync. The deployed handler accepts
  // either a slug or card_name; locally we match both against the same record.
  // We still hit the API afterwards to merge in DB-only stats (approval odds,
  // medians, numeric card_id) so the page isn't missing those sections.
  if (!isBrowser && process.env.NODE_ENV === 'development') {
    try {
      const fs = await import('fs/promises');
      const path = await import('path');
      const filePath = path.join(process.cwd(), '..', '..', 'data', 'cards.json');
      const fileContent = await fs.readFile(filePath, 'utf8');
      const data = JSON.parse(fileContent) as { cards: LocalCard[] };
      const match = (data.cards || []).find(
        (c) => c.slug === cardName || c.name === cardName,
      );
      if (match) {
        const local = {
          ...match,
          card_id: match.card_id ?? match.slug,
          card_name: match.card_name ?? match.name ?? '',
          card_image_link: match.card_image_link ?? match.image,
        } as Card;

        try {
          const res = await fetchWithRetry(`${API_BASE}/card?card_name=${encodeURIComponent(cardName)}`, {
            next: { revalidate: 300 },
          });
          if (res.ok) {
            const apiCard = (await res.json()) as Partial<Card>;
            const statsOverlay: Partial<Card> = {};
            for (const k of DB_ONLY_CARD_FIELDS) {
              if (apiCard[k] !== undefined) {
                (statsOverlay as Record<string, unknown>)[k] = apiCard[k];
              }
            }
            // The API may also override card_id with the numeric DB id.
            if (typeof apiCard.card_id === 'number') statsOverlay.card_id = apiCard.card_id;
            return { ...local, ...statsOverlay };
          }
        } catch {
          // API unreachable in dev — fall back to local-only card.
        }
        return local;
      }
    } catch {
      // Fall through to network fetch when local file isn't built yet.
    }
  }
  return getPublicCard(cardName);
}

export async function getCardGraphs(cardName: string, signal?: AbortSignal): Promise<GraphData[]> {
  const res = await fetchWithRetry(`${API_BASE}/graphs?card_name=${encodeURIComponent(cardName)}`, {
    signal, next: { revalidate: 300 },
  });
  if (!res.ok) throw new Error('Failed to fetch graphs');
  return res.json();
}

// Raw record row exposed publicly (PII columns submitter_id / submitter_ip
// are stripped server-side). Used by the card-page "Raw data" table view.
export interface CardRecord {
  record_id: number;
  credit_score: number | null;
  credit_score_source: number | null;
  result: 0 | 1;
  listed_income: number | null;
  length_credit: number | null;
  starting_credit_limit: number | null;
  reason_denied: string | null;
  bank_customer: 0 | 1 | null;
  inquiries_3: number | null;
  inquiries_12: number | null;
  inquiries_24: number | null;
  submit_datetime: string;
  date_applied: string | null;
}

export async function getCardRecords(cardName: string, signal?: AbortSignal): Promise<CardRecord[]> {
  const res = await fetchWithRetry(`${API_BASE}/card-records?card_name=${encodeURIComponent(cardName)}`, {
    signal, next: { revalidate: 300 },
  });
  if (!res.ok) throw new Error('Failed to fetch card records');
  return res.json();
}

// Client-side authenticated API calls
export async function getRecords(token: string) {
  const res = await fetch(`${API_BASE}/records`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    console.error('getRecords error:', res.status, errorText);
    throw new Error(`Failed to fetch records: ${res.status}`);
  }
  return res.json();
}

export async function createRecord(data: unknown, token: string) {
  const res = await fetch(`${API_BASE}/records`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error('Failed to create record');
  return res.json();
}

export async function deleteRecord(recordId: number, token: string) {
  const res = await fetch(`${API_BASE}/records?record_id=${recordId}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  if (!res.ok) throw new Error('Failed to delete record');
  return res.json();
}

export async function updateRecord(recordId: number, data: unknown, token: string) {
  const res = await fetch(`${API_BASE}/records?record_id=${recordId}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to update record: ${errorText}`);
  }
  return res.json();
}

export async function getReferrals(token: string) {
  // Cache-bust CloudFront so a refetch right after a POST returns fresh data
  // (otherwise a freshly submitted pending referral can be hidden by a stale cached response).
  const res = await fetch(`${API_BASE}/referrals?_=${Date.now()}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    console.error('getReferrals error:', res.status, errorText);
    throw new Error(`Failed to fetch referrals: ${res.status}`);
  }
  return res.json();
}

export async function createReferral(data: unknown, token: string) {
  const res = await fetch(`${API_BASE}/referrals`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error('Failed to create referral');
  return res.json();
}

export async function archiveReferral(referralId: number, token: string) {
  const res = await fetch(`${API_BASE}/referrals`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ referral_id: referralId }),
  });
  if (!res.ok) throw new Error('Failed to archive referral');
  return res.json();
}

// Dismisses the "expired link" warning for a card the user chose not to
// replace. Server-side this rewrites the auto-archive reason on every
// auto-archived link for the card, so the warning stays gone across devices.
export async function dismissExpiredReferralWarning(cardId: string, token: string) {
  const res = await fetch(`${API_BASE}/referrals`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ action: 'dismiss', card_id: cardId }),
  });
  if (!res.ok) throw new Error('Failed to dismiss warning');
  return res.json();
}

// Wallet types and API functions
// One user pick for a selectable reward block on a held card. Cash+ (5%
// quarterly) stores two rows per wallet card; Custom Cash stores one.
// Identified by (reward_category, reward_rate) so we can match it back
// to the YAML reward block without leaking array indexes.
export interface WalletCardSelection {
  reward_category: string;
  reward_rate: number;
  selected_category: string;
  auto_renew: boolean;
}

export interface WalletCard {
  id: number;
  card_id: number;
  card_name: string;
  bank: string;
  card_image_link?: string;
  acquired_month?: number;
  acquired_year?: number;
  sort_order?: number | null;
  created_at: string;
  user_rating?: number | null;
  selections?: WalletCardSelection[];
  // Set when the card has been closed. GET /wallet only returns open cards, so
  // this is null on every row it returns; kept on the type for completeness.
  closed_date?: string | null;
}

export async function getWallet(token: string): Promise<WalletCard[]> {
  const res = await fetch(`${API_BASE}/wallet`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    console.error('getWallet error:', res.status, errorText);
    throw new Error(`Failed to fetch wallet: ${res.status}`);
  }
  return res.json();
}

export async function addToWallet(
  cardId: number,
  acquiredMonth?: number,
  acquiredYear?: number,
  token?: string
): Promise<{ message: string; id: number; card_id: number }> {
  if (!token) throw new Error('Authentication required');
  const res = await fetch(`${API_BASE}/wallet`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      card_id: cardId,
      acquired_month: acquiredMonth || null,
      acquired_year: acquiredYear || null,
    }),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to add card to wallet: ${errorText}`);
  }
  return res.json();
}

export async function updateWalletCard(
  walletRowId: number,
  acquiredMonth: number | undefined,
  acquiredYear: number | undefined,
  token: string
): Promise<{ message: string; id: number }> {
  const res = await fetch(`${API_BASE}/wallet/${walletRowId}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      acquired_month: acquiredMonth || null,
      acquired_year: acquiredYear || null,
    }),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to update wallet card: ${errorText}`);
  }
  return res.json();
}

// Persist drag-to-reorder of wallet rows. The order is the desired display
// order (top to bottom). Server writes sort_order = index for each id.
export async function reorderWallet(
  order: number[],
  token: string
): Promise<{ message: string; count: number }> {
  const res = await fetch(`${API_BASE}/wallet/reorder`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ order }),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to reorder wallet: ${errorText}`);
  }
  return res.json();
}

export async function removeFromWallet(walletRowId: number, token: string): Promise<{ message: string }> {
  const res = await fetch(`${API_BASE}/wallet/${walletRowId}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to remove card from wallet: ${errorText}`);
  }
  return res.json();
}

// Wallet history: one row per recorded lifecycle event on a wallet card —
// a product change (converted to another product, same issuer) or a closure.
// Sorted newest-first by the API. For a closure new_card_* is null and
// change_date is the close date; opened_month/opened_year give the open date
// so the history can show the full credit-history span.
export interface WalletCardEvent {
  id: number;
  user_card_id: number | null;
  event_type: 'product_change' | 'card_closed';
  old_card_id: number;
  new_card_id: number | null;
  change_date: string;
  reason: 'voluntary' | 'forced' | null;
  note: string | null;
  created_at: string;
  old_card_name: string | null;
  old_card_image_link: string | null;
  new_card_name: string | null;
  new_card_image_link: string | null;
  bank: string | null;
  opened_month: number | null;
  opened_year: number | null;
}

export async function getWalletEvents(token: string): Promise<WalletCardEvent[]> {
  const res = await fetch(`${API_BASE}/wallet/events`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to fetch wallet events: ${errorText}`);
  }
  return res.json();
}

export interface ProductChangeBody {
  new_card_id: number;
  change_date?: string;
  reason?: 'voluntary' | 'forced';
  note?: string;
}

export async function productChangeWalletCard(
  walletRowId: number,
  body: ProductChangeBody,
  token: string,
): Promise<{
  message: string;
  event_id: number;
  wallet_card_id: number;
  old_card_id: number;
  new_card_id: number;
  change_date: string;
}> {
  const res = await fetch(`${API_BASE}/wallet/${walletRowId}/product-change`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(errorText || `Failed to record product change: ${res.status}`);
  }
  return res.json();
}

// Close a wallet card: keeps the row (and its open date) for credit-history
// tracking but removes it from the active wallet, and logs a closure event.
// Distinct from removeFromWallet, which hard-deletes with no history.
export interface CloseCardBody {
  close_date?: string;
  reason?: 'voluntary' | 'forced';
  note?: string;
}

export async function closeWalletCard(
  walletRowId: number,
  body: CloseCardBody,
  token: string,
): Promise<{
  message: string;
  event_id: number;
  wallet_card_id: number;
  card_id: number;
  close_date: string;
}> {
  const res = await fetch(`${API_BASE}/wallet/${walletRowId}/close`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(errorText || `Failed to close card: ${res.status}`);
  }
  return res.json();
}

// User category selections per wallet card (Cash+, Custom Cash, etc).
// PUT replaces the active set wholesale — partial updates aren't supported.
export interface UpdateSelectionsBody {
  selections: Array<{
    reward_category: string;
    reward_rate: number;
    selected_category: string;
  }>;
  auto_renew: boolean;
}

export async function updateWalletCardSelections(
  walletRowId: number,
  body: UpdateSelectionsBody,
  token: string,
): Promise<{ message: string; count: number; auto_renew: boolean }> {
  const res = await fetch(`${API_BASE}/wallet/${walletRowId}/selections`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to update selections: ${errorText}`);
  }
  return res.json();
}

export async function clearWalletCardSelections(
  walletRowId: number,
  token: string,
): Promise<{ message: string }> {
  const res = await fetch(`${API_BASE}/wallet/${walletRowId}/selections`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to clear selections: ${errorText}`);
  }
  return res.json();
}

// NearbyPlace describes a single Google Places result as returned by the
// backend. Used inline by WalletPicksNearbyResponse below; the public
// /nearby-recommendations endpoint that returns this shape directly is
// still alive for the iOS app but no longer has a TS client here.
export interface NearbyPlace {
  id: string;
  name: string;
  primaryType: string | null;
  types: string[];
  address: string | null;
  lat: number | null;
  lng: number | null;
}

// Wallet-picks endpoints — backend computes the best card from the user's
// wallet for a given store or geo coordinate. Replaces client-side
// `rankCards` calls in StorePersonalRow + BestCardHere.

export interface WalletPickPlace {
  card: Card;
  rateLabel: string;
  context: string;
  effectiveRate: number;
  unit: 'percent' | 'points_per_dollar';
}

export interface WalletPickUnconfiguredCard {
  walletRowId: number;
  cardSlug: string;
  cardName: string;
  cardImageLink?: string;
  potentialRate: number;
  potentialUnit: 'percent' | 'points_per_dollar';
}

export interface WalletPickPlaceMatch {
  best: WalletPickPlace;
  next?: WalletPickPlace;
  label: string;
  brandSlug: string | null;
  categoryId: string;
  unconfiguredCards: WalletPickUnconfiguredCard[];
}

export interface WalletPicksNearbyResponse {
  merchants: Array<{ place: NearbyPlace; match: WalletPickPlaceMatch }>;
  cached: boolean;
}

export async function getNearbyWalletPicks(
  lat: number,
  lng: number,
  token: string,
): Promise<WalletPicksNearbyResponse> {
  const res = await fetch(`${API_BASE}/wallet-picks/nearby`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ lat, lng }),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to fetch nearby wallet picks: ${res.status} ${errorText}`);
  }
  return res.json();
}

// Mirrors RankedPick from storeRanking.ts. Defined separately here so
// callers that only need the API response shape don't have to pull in
// the ranker module.
export interface WalletPickRankedPick {
  card: Card;
  rate: number;
  unit: 'percent' | 'points_per_dollar';
  effectiveRate: number;
  reason: string;
  badge?: string;
  source: 'co_brand' | 'also_earns' | 'category' | 'flat_rate';
  matchMode?:
    | 'direct'
    | 'rotating_current'
    | 'rotating_eligible'
    | 'user_choice'
    | 'user_selected'
    | 'top_spend';
  channel?: 'both' | 'online' | 'in_store';
  note?: string;
}

export interface WalletPicksStoreResponse {
  picks: WalletPickRankedPick[];
  store: { slug: string; name: string };
}

export async function getStoreWalletPicks(
  storeSlug: string,
  token: string,
  maxPicks = 20,
): Promise<WalletPicksStoreResponse> {
  const res = await fetch(`${API_BASE}/wallet-picks/store`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ store_slug: storeSlug, maxPicks }),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to fetch store wallet picks: ${res.status} ${errorText}`);
  }
  return res.json();
}

// Recent records for ticker (no auth required)
export interface RecentRecord {
  record_id: number;
  result: number;
  credit_score: number;
  listed_income: number;
  submit_datetime: string;
  card_name: string;
  card_image_link?: string;
  bank: string;
}

export async function getRecentRecords(): Promise<RecentRecord[]> {
  const res = await fetchWithRetry(`${API_BASE}/recent-records`, {
    next: { revalidate: 300 },
  });
  if (!res.ok) return [];
  return res.json();
}

// Track card page views (no auth required, fire-and-forget)
export async function trackCardView(cardId: number): Promise<void> {
  await fetch(`${API_BASE}/card-view`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    keepalive: true,
    body: JSON.stringify({ card_id: cardId }),
  });
  // Fire and forget - don't throw on error
}

// Get card view counts for explore page sorting
export async function getCardViewCounts(period: 'trending' | 'all-time' = 'trending'): Promise<Record<number, number>> {
  const days = period === 'trending' ? 30 : 0;
  const res = await fetchWithRetry(`${API_BASE}/card-view?period=${days}`, {
    next: { revalidate: 300 },
  });
  if (!res.ok) return {};
  const data = await res.json();
  return data.views || {};
}

// View counts for editorial content, keyed by slug (articles) / id (news).
export type EditorialViewCounts = {
  article: Record<string, number>;
  news: Record<string, number>;
};

const EMPTY_EDITORIAL_VIEWS: EditorialViewCounts = { article: {}, news: {} };

// Track an article/news page view (no auth required, fire-and-forget)
export async function trackContentView(
  contentType: 'article' | 'news',
  contentKey: string,
): Promise<void> {
  await fetch(`${API_BASE}/content-view`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    keepalive: true,
    body: JSON.stringify({ content_type: contentType, content_key: contentKey }),
  });
  // Fire and forget - don't throw on error
}

// Get article + news view counts over the trailing `periodDays` window
// (0 = all-time). Used to rank the landing page editorial lane by "top
// viewed this week" and to show all-time counts on article/news pages.
export async function getContentViewCounts(periodDays = 7, signal?: AbortSignal): Promise<EditorialViewCounts> {
  const res = await fetchWithRetry(`${API_BASE}/content-view?period=${periodDays}`, {
    signal,
    next: { revalidate: 300 },
  });
  if (!res.ok) return EMPTY_EDITORIAL_VIEWS;
  const data = await res.json();
  const views = data.views || {};
  return { article: views.article || {}, news: views.news || {} };
}

// Track an engagement event on a /best-card-for/{slug} store page — a page
// 'visit' or an 'affiliate_click' on the store's affiliate CTA. No auth,
// fire-and-forget (keepalive so the click event survives navigation).
export async function trackStoreEvent(
  eventType: 'visit' | 'affiliate_click',
  storeSlug: string,
): Promise<void> {
  try {
    await fetch(`${API_BASE}/store-event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      body: JSON.stringify({
        event_type: eventType,
        store_slug: storeSlug,
      }),
    });
  } catch {
    // fire and forget - don't throw on error
  }
}

export interface StorePageEventStat {
  slug: string;
  visits: number;
  clicks: number;
  hasAffiliate: boolean;
}

export interface StorePageEventStatsResponse {
  stores: StorePageEventStat[];
}

// Admin-only: per-store visit + affiliate-click counts for the
// /best-card-for store pages over the trailing `period` days (0 = all-time).
// Requires an admin Firebase token. Returns [] on error.
export async function getStorePageEventStats(
  token: string,
  period = 30,
): Promise<StorePageEventStatsResponse> {
  const res = await fetch(`${API_BASE}/store-event?period=${period}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) return { stores: [] };
  const data = await res.json();
  return { stores: Array.isArray(data.stores) ? data.stores : [] };
}

// Track a multi-card comparison so we can rank "frequently compared" partners
// per card. Slugs are deduplicated and unordered server-side; fire-and-forget.
export async function trackCardCompareEvent(slugs: string[]): Promise<void> {
  const unique = [...new Set(slugs.filter(Boolean))];
  if (unique.length < 2) return;
  try {
    await fetch(`${API_BASE}/card-compare-event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      body: JSON.stringify({ slugs: unique }),
    });
  } catch {
    // ignore
  }
}

export interface ComparePartner {
  slug: string;
  count: number;
}

// Pull the top N most-frequently-compared partner cards for a given card slug.
// Used to populate "Often compared with" chips on the card detail page.
export async function getComparePartners(slug: string, limit = 5, signal?: AbortSignal): Promise<ComparePartner[]> {
  try {
    const res = await fetchWithRetry(
      `${API_BASE}/card-compare-event?slug=${encodeURIComponent(slug)}&limit=${limit}`,
      { signal, next: { revalidate: 600 } },
    );
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.partners) ? data.partners : [];
  } catch {
    return [];
  }
}

export type BestCardHereReportReason =
  | 'wrong_category'
  | 'wrong_card'
  | 'merchant_missing'
  | 'other';

export interface BestCardHereReportPayload {
  reason: BestCardHereReportReason;
  notes?: string;
  merchant_place_id?: string;
  merchant_name: string;
  merchant_address?: string;
  merchant_category?: string;
  merchant_distance?: string;
  recommended_card_id?: number;
  recommended_card_name?: string;
  rate_label?: string;
  rate_context?: string;
  wallet_size?: number;
}

export async function submitBestCardHereReport(
  payload: BestCardHereReportPayload,
): Promise<void> {
  const token = await getAnonymousAuthToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${API_BASE}/best-card-here-report`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    let message = 'Failed to submit report';
    try {
      const data = await res.json();
      if (data && typeof data.error === 'string') message = data.error;
    } catch {
      // ignore JSON parse failures, use default message
    }
    throw new Error(message);
  }
}

export type CardApplyClickSource = 'direct' | 'referral';

export async function trackCardApplyClick(
  cardId: number,
  clickSource: CardApplyClickSource = 'direct'
): Promise<void> {
  const token = await getAnonymousAuthToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  await fetch(`${API_BASE}/card-apply-click`, {
    method: 'POST',
    headers,
    keepalive: true,
    body: JSON.stringify({
      card_id: cardId,
      click_source: clickSource,
    }),
  });
  // Fire and forget - don't throw on error
}

// One-tap self-reported outcome after an apply click ("did you apply?"
// check-in on the card page). Anonymous tier-1 signal: directional data
// linked server-side to the click via uid/ip_hash, separate from full
// /records data points. Backend endpoint not built yet — fire and forget.
export type ApplyOutcome = 'approved' | 'denied' | 'pending' | 'just_looking';

export async function trackApplyOutcome(
  cardId: number,
  outcome: ApplyOutcome
): Promise<void> {
  const token = await getAnonymousAuthToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  await fetch(`${API_BASE}/apply-outcome`, {
    method: 'POST',
    headers,
    keepalive: true,
    body: JSON.stringify({
      card_id: cardId,
      outcome,
    }),
  });
  // Fire and forget - don't throw on error
}

export interface CardApplyClickBreakdown {
  direct: number;
  referral: number;
  total: number;
  // Unique-click counts use COUNT(DISTINCT COALESCE(user_id, ip_hash)) on
  // the per-row click log. Only post-rollout clicks contribute (legacy
  // aggregated counts have no per-user info), so for old cards the totals
  // can exceed unique_total significantly until the new log fills in.
  unique_direct: number;
  unique_referral: number;
  unique_total: number;
}

// Aggregated apply-click counts per card, broken down by click source.
// `period` is in days; pass 0 for all-time. Used by the admin dashboard.
// Normalizes the response so older API deployments (which return
// `{[id]: number}` instead of `{[id]: {direct, referral, total, ...}}`)
// still produce sane totals — direct/referral and unique fields default
// to 0 until the backend catches up.
export async function getCardApplyClicksBreakdown(
  period: number = 30
): Promise<Record<number, CardApplyClickBreakdown>> {
  const res = await fetch(
    `${API_BASE}/card-apply-click?period=${period}&breakdown=source`,
    { cache: 'no-store' }
  );
  if (!res.ok) return {};
  const data = await res.json();
  const raw = (data.clicks || {}) as Record<string, number | Partial<CardApplyClickBreakdown>>;
  const normalized: Record<number, CardApplyClickBreakdown> = {};
  for (const [id, value] of Object.entries(raw)) {
    const cardId = Number(id);
    if (typeof value === 'number') {
      normalized[cardId] = {
        direct: 0,
        referral: 0,
        total: value,
        unique_direct: 0,
        unique_referral: 0,
        unique_total: 0,
      };
    } else {
      const direct = value.direct ?? 0;
      const referral = value.referral ?? 0;
      const uniqueDirect = value.unique_direct ?? 0;
      const uniqueReferral = value.unique_referral ?? 0;
      normalized[cardId] = {
        direct,
        referral,
        total: value.total ?? direct + referral,
        unique_direct: uniqueDirect,
        unique_referral: uniqueReferral,
        unique_total: value.unique_total ?? uniqueDirect + uniqueReferral,
      };
    }
  }
  return normalized;
}

export interface ApplyOutcomeBreakdown {
  approved: number;
  denied: number;
  pending: number;
  just_looking: number;
  total: number;
}

function normalizeApplyOutcomes(
  raw: Record<string, Partial<ApplyOutcomeBreakdown>>
): Record<number, ApplyOutcomeBreakdown> {
  const normalized: Record<number, ApplyOutcomeBreakdown> = {};
  for (const [id, value] of Object.entries(raw)) {
    const approved = value.approved ?? 0;
    const denied = value.denied ?? 0;
    const pending = value.pending ?? 0;
    const justLooking = value.just_looking ?? 0;
    normalized[Number(id)] = {
      approved,
      denied,
      pending,
      just_looking: justLooking,
      total: value.total ?? approved + denied + pending + justLooking,
    };
  }
  return normalized;
}

// Aggregated self-reported apply outcomes per card from the post-apply
// check-in prompt. `period` is in days; pass 0 for all-time. These are
// anonymous tier-1 signals (one row per visitor+card, deduped server-side)
// and are NOT the same as the full records data points. Used by the admin
// dashboard to gauge the click -> outcome funnel. Returns {} on error.
export async function getApplyOutcomesBreakdown(
  period: number = 30
): Promise<Record<number, ApplyOutcomeBreakdown>> {
  const res = await fetch(
    `${API_BASE}/apply-outcome?period=${period}`,
    { cache: 'no-store' }
  );
  if (!res.ok) return {};
  const data = await res.json();
  return normalizeApplyOutcomes(data.outcomes || {});
}

// Window for the card page's check-ins line. The copy there names it, so
// change both together.
export const CARD_PAGE_APPLY_OUTCOME_DAYS = 90;

// Last-90-day apply outcomes for every card, for the card page's check-ins
// line under the Apply button. ISR-safe (revalidate, not no-store) and the
// same URL for every card, so all card pages share one cached fetch. The
// endpoint has no per-card filter; callers pick their id.
export async function getAllApplyOutcomes(
  signal?: AbortSignal
): Promise<Record<number, ApplyOutcomeBreakdown>> {
  const res = await fetchWithRetry(`${API_BASE}/apply-outcome?period=${CARD_PAGE_APPLY_OUTCOME_DAYS}`, {
    signal, next: { revalidate: 300 },
  });
  if (!res.ok) return {};
  const data = await res.json();
  return normalizeApplyOutcomes(data.outcomes || {});
}

// CardWire - card metric change history
export interface CardWireEntry {
  id: number;
  card_id: number;
  card_name: string;
  card_image_link?: string;
  field: string;
  old_value: string | null;
  new_value: string | null;
  // Bonus unit (cash / points / miles / free_nights) for signup_bonus_value
  // rows, so values are never compared across units. Null on legacy rows
  // written before the column existed.
  unit?: string | null;
  changed_at: string;
}

export async function getCardWire(cardId: number, signal?: AbortSignal): Promise<CardWireEntry[]> {
  const res = await fetchWithRetry(`${API_BASE}/card-wire?card_id=${cardId}&limit=20`, {
    signal, next: { revalidate: 300 },
  });
  if (!res.ok) return [];
  const data = await res.json();
  return data.changes || [];
}

// One card-to-card product-change flow, aggregated across every wallet that
// logged the move. `share` is this edge's percentage of its direction's total.
export interface ProductChangeEdge {
  card_id: number;
  card_name: string;
  bank: string;
  card_image_link: string | null;
  count: number;
  // Provenance split behind `count`. Member wallet entries and r/CreditCards
  // reports are weighted equally; the split is kept so the page can say where
  // its numbers came from.
  wallet_count: number;
  reddit_count: number;
  // How many of the moves the cardholder did not choose (issuer-initiated).
  forced: number;
  share: number;
  last_change_date: string | null;
}

export interface CardProductChanges {
  card_id: number;
  // Cards people product-changed INTO this card.
  inbound: ProductChangeEdge[];
  // Cards people product-changed this card INTO.
  outbound: ProductChangeEdge[];
  inbound_total: number;
  outbound_total: number;
  // Page-level provenance totals across both directions.
  wallet_total: number;
  reddit_total: number;
  // Distinct partner cards before the top-N slice — greater than the array
  // length when the tail was truncated.
  inbound_edge_count: number;
  outbound_edge_count: number;
}

export const EMPTY_PRODUCT_CHANGES: CardProductChanges = {
  card_id: 0,
  inbound: [],
  outbound: [],
  inbound_total: 0,
  outbound_total: 0,
  wallet_total: 0,
  reddit_total: 0,
  inbound_edge_count: 0,
  outbound_edge_count: 0,
};

// Pull the product-change graph around one card. Takes the numeric DB card id
// (wallet_card_events stores ids, not slugs). Never throws: an empty graph and
// a failed request render the same way, which is "no section".
export async function getCardProductChanges(
  cardId: number,
  limit = 6,
  signal?: AbortSignal,
): Promise<CardProductChanges> {
  try {
    const res = await fetchWithRetry(
      `${API_BASE}/card-product-changes?card_id=${cardId}&limit=${limit}`,
      { signal, next: { revalidate: 300 } },
    );
    if (!res.ok) return EMPTY_PRODUCT_CHANGES;
    const data = await res.json();
    return {
      ...EMPTY_PRODUCT_CHANGES,
      ...data,
      inbound: Array.isArray(data.inbound) ? data.inbound : [],
      outbound: Array.isArray(data.outbound) ? data.outbound : [],
    };
  } catch {
    return EMPTY_PRODUCT_CHANGES;
  }
}

export async function getAllCardWire(limit = 100): Promise<CardWireEntry[]> {
  const res = await fetchWithRetry(`${API_BASE}/card-wire?limit=${limit}`, {
    next: { revalidate: 300 },
  });
  if (!res.ok) return [];
  const data = await res.json();
  return data.changes || [];
}

// Track referral impressions and clicks. Auth is optional — if the user is
// signed in we attach their Firebase ID token so the backend can record the
// uid for unique-click counting; anonymous calls still work.
export async function trackReferralEvent(
  referralId: number,
  eventType: 'impression' | 'click'
): Promise<void> {
  const token = await getAnonymousAuthToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  await fetch(`${API_BASE}/referral-stats`, {
    method: 'POST',
    headers,
    keepalive: true,
    body: JSON.stringify({
      referral_id: referralId,
      event_type: eventType,
    }),
  });
  // Fire and forget - don't throw on error
}

// Leaderboard - top contributors
export interface LeaderboardEntry {
  display_name: string;
  records_count: number;
  approved_count: number;
  denied_count: number;
  first_submission: string;
  last_submission: string;
}

export interface LeaderboardStats {
  total_records: number;
  total_contributors: number;
  total_approved: number;
  total_denied: number;
}

export interface LeaderboardResponse {
  leaderboard: LeaderboardEntry[];
  stats: LeaderboardStats;
}

export async function getLeaderboard(limit = 25): Promise<LeaderboardResponse> {
  const res = await fetchWithRetry(`${API_BASE}/leaderboard?limit=${limit}`, {
    next: { revalidate: 300 },
  });
  if (!res.ok) {
    throw new Error('Failed to fetch leaderboard');
  }
  return res.json();
}

// Newsletter subscription (Brevo-backed). available=false means the backend
// has no Brevo credentials configured; the settings row hides itself then.
export interface NewsletterSettings {
  available: boolean;
  subscribed: boolean;
}

export async function getNewsletterSettings(token: string): Promise<NewsletterSettings> {
  const res = await fetch(`${API_BASE}/newsletter-settings`, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
    cache: 'no-store',
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to load newsletter settings: ${errorText}`);
  }
  return res.json();
}

export async function updateNewsletterSettings(
  subscribed: boolean,
  token: string
): Promise<NewsletterSettings> {
  const res = await fetch(`${API_BASE}/newsletter-settings`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ subscribed }),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to update newsletter settings: ${errorText}`);
  }
  return res.json();
}

// Idempotent upsert of the signed-in user into the Brevo newsletter audience,
// fired on login so new signups get the welcome email within minutes instead
// of after the nightly sync. Fire-and-forget: never touches unsubscribe state
// server-side, and a failure just means the nightly sync picks the user up.
export async function registerNewsletterContact(token: string): Promise<void> {
  try {
    await fetch(`${API_BASE}/newsletter-register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    // Non-critical; the nightly newsletter sync is the backstop.
  }
}

// Delete user account (removes referrals and wallet, keeps records anonymized)
export async function deleteAccount(token: string): Promise<{ message: string }> {
  const res = await fetch(`${API_BASE}/account`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to delete account: ${errorText}`);
  }
  return res.json();
}

// Check Odds types and API functions
export interface CheckOddsCard {
  card_id: string | number;
  card_name: string;
  slug: string;
  bank: string;
  card_image_link?: string;
  annual_fee?: number;
  reward_type?: string;
  tags?: string[];
  approved_count: number;
  total_records: number;
  approved_data_points: number;
  available_metrics: number;
  credit_score_sample_count: number;
  income_sample_count: number;
  length_credit_sample_count: number;
  stats_updated_at: string | null;
  latest_approved_application: string | null;
  // Compatibility flag: all three fields have enough observations.
  has_enough_data: boolean;
  median_credit_score: number | null;
  median_income: number | null;
  median_length_credit: number | null;
  above_credit_score: boolean | null;
  above_income: boolean | null;
  above_length_credit: boolean | null;
  match_score: number;
}

export interface CheckOddsResponse {
  cards: CheckOddsCard[];
  search: {
    credit_score: number;
    income: number;
    length_credit: number;
  };
}

export interface ApprovalSearch {
  id: number;
  credit_score: number;
  income: number;
  length_credit: number;
  created_at: string;
}

export async function checkOdds(
  data: { credit_score: number; income: number; length_credit: number },
  token: string
): Promise<CheckOddsResponse> {
  const res = await fetch(`${API_BASE}/check-odds`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to check odds: ${errorText}`);
  }
  return res.json();
}

export async function getApprovalSearches(token: string): Promise<ApprovalSearch[]> {
  const res = await fetch(`${API_BASE}/check-odds`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to fetch searches: ${errorText}`);
  }
  return res.json();
}

// Card Ratings
export interface CardRatingAggregates {
  count: number;
  average: number | null;
}

// Ratings resolve to a card by numeric card_id when one is passed (stable
// across card renames), falling back to the card_name string otherwise. The web
// always has the numeric id (from getCard / the wallet), so it passes it; the
// card_name is kept for legacy/iOS callers and as a human-readable fallback.
function ratingsCardIdParam(cardId?: number | string): string {
  return cardId != null && cardId !== '' ? `&card_id=${encodeURIComponent(String(cardId))}` : '';
}

export async function getCardRatings(cardName: string, cardId?: number | string, signal?: AbortSignal): Promise<CardRatingAggregates> {
  const res = await fetchWithRetry(
    `${API_BASE}/ratings?card_name=${encodeURIComponent(cardName)}${ratingsCardIdParam(cardId)}`,
    {
      signal, next: { revalidate: 300 },
    }
  );
  if (!res.ok) return { count: 0, average: null };
  return res.json();
}

export async function getUserCardRating(cardName: string, token: string, cardId?: number | string): Promise<number | null> {
  const res = await fetch(
    `${API_BASE}/ratings/me?card_name=${encodeURIComponent(cardName)}${ratingsCardIdParam(cardId)}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    }
  );
  if (!res.ok) return null;
  const data = await res.json();
  return data.rating;
}

// Public rate-a-card endpoint: works signed-out (server dedupes by a salted
// IP hash) or signed-in (pass a token to upsert the account's rating).
export async function submitPublicCardRating(
  cardName: string,
  rating: number,
  comment?: string,
  token?: string | null,
  cardId?: number | string
): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${API_BASE}/ratings`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      card_name: cardName,
      ...(cardId != null && cardId !== '' ? { card_id: cardId } : {}),
      rating,
      ...(comment?.trim() ? { comment: comment.trim() } : {}),
    }),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to submit rating: ${errorText}`);
  }
}

export async function submitCardRating(
  cardName: string,
  rating: number,
  token: string,
  cardId?: number | string
): Promise<void> {
  const res = await fetch(`${API_BASE}/ratings/me`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      card_name: cardName,
      ...(cardId != null && cardId !== '' ? { card_id: cardId } : {}),
      rating,
    }),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to submit rating: ${errorText}`);
  }
}

// ============ ADMIN API FUNCTIONS ============

// Admin Graphs
export interface AdminGraphsData {
  records_daily: { date: string; count: number }[];
  searches_daily: { date: string; count: number }[];
  referrals_daily: { date: string; count: number }[];
  dau_daily: { date: string; count: number }[];
}

export async function getAdminGraphs(token: string, days = 30): Promise<AdminGraphsData> {
  const res = await fetch(`${API_BASE}/admin/graphs?days=${days}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to fetch admin graphs: ${res.status} ${errorText}`);
  }
  return res.json();
}

// Admin Stats
export interface AdminStats {
  total_records: number;
  total_referrals: number;
  total_users: number;
  pending_referrals: number;
  // Records the silent risk check is keeping out of public stats.
  held_records?: number;
  records_today: number;
  records_this_week: number;
  top_cards: { card_name: string; count: number }[];
}

export async function getAdminStats(token: string): Promise<AdminStats> {
  const res = await fetch(`${API_BASE}/admin/stats`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to fetch admin stats: ${res.status} ${errorText}`);
  }
  return res.json();
}

// Admin Records
// The admin records endpoint returns every stored field on every row, filtered
// or not, so these live on the base type rather than a Detail variant. They stay
// optional because rows predating a column carry null.
export interface AdminRecord {
  record_id: number;
  card_id: number;
  card_name: string;
  card_image_link?: string;
  bank: string;
  credit_score: number;
  listed_income: number;
  length_credit: number;
  result: boolean;
  submit_datetime: string;
  date_applied?: string;
  submitter_id: string;
  submitter_email?: string;
  submitter_ip_address?: string;
  credit_score_source?: number;
  starting_credit_limit?: number | null;
  bank_customer?: boolean | number;
  reason_denied?: string | null;
  reason_denied_code?: string | null;
  total_open_cards?: number | null;
  inquiries_3?: number | null;
  inquiries_12?: number | null;
  inquiries_24?: number | null;
  // 1 = published, 0 = held out of public stats, 2 = rejected by an admin
  // (see apps/api/src/lib/record-risk.js).
  admin_review?: number;
  risk_flags?: RiskFlag[];
}

// One signal from the silent record-risk check. `weight` adds toward the
// hold threshold (3).
export interface RiskFlag {
  code: string;
  label: string;
  weight: number;
}

// Account-level context shown next to a pending referral.
export interface SubmitterRisk {
  first_seen_at: string | null;
  record_count: number;
  held_count: number;
  rejected_count?: number;
  flags: RiskFlag[];
}

// Retained as an alias: the endpoint no longer distinguishes summary from
// detail, but existing call sites still name this type.
export type AdminRecordDetail = AdminRecord;

export interface AdminRecordsResponse {
  records: AdminRecord[];
  total: number;
  limit: number;
  offset: number;
}

export async function getAdminRecords(
  token: string,
  limit = 100,
  offset = 0,
  cardId?: number,
  heldOnly = false
): Promise<AdminRecordsResponse> {
  let url = `${API_BASE}/admin/records?limit=${limit}&offset=${offset}`;
  if (cardId) url += `&card_id=${cardId}`;
  if (heldOnly) url += `&held=true`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to fetch admin records: ${res.status} ${errorText}`);
  }
  return res.json();
}

export async function updateAdminRecord(
  data: { record_id: number; [key: string]: unknown },
  token: string
): Promise<{ message: string; record_id: number }> {
  const res = await fetch(`${API_BASE}/admin/records`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to update record: ${errorText}`);
  }
  return res.json();
}

export async function createAdminRecord(
  data: unknown,
  token: string
): Promise<{ message: string; record_id: number }> {
  const res = await fetch(`${API_BASE}/admin/records`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to create record: ${errorText}`);
  }
  return res.json();
}

export async function deleteAdminRecord(
  recordId: number,
  token: string
): Promise<{ message: string }> {
  const res = await fetch(`${API_BASE}/admin/records?record_id=${recordId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to delete record: ${errorText}`);
  }
  return res.json();
}

// Admin Referrals
export interface AdminReferral {
  referral_id: number;
  card_id: number;
  card_name: string;
  card_image_link?: string;
  bank: string;
  referral_link: string;
  card_referral_link?: string;
  submitter_id: string;
  submitter_email?: string;
  submit_datetime: string;
  admin_approved: number;
  archived_at: string | null;
  archived_reason?: string | null;
  last_validated_at?: string | null;
  validation_status?: 'valid' | 'expired' | 'unreachable' | null;
  validation_consecutive_failures?: number;
  impressions: number;
  clicks: number;
  unique_clicks?: number;
  submitter_risk?: SubmitterRisk | null;
}

export interface AdminReferralsResponse {
  referrals: AdminReferral[];
  total: number;
  limit: number;
  offset: number;
}

export async function getAdminReferrals(
  token: string,
  limit = 100,
  offset = 0,
  pendingOnly = false
): Promise<AdminReferralsResponse> {
  const url = `${API_BASE}/admin/referrals?limit=${limit}&offset=${offset}${pendingOnly ? '&pending=true' : ''}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to fetch admin referrals: ${res.status} ${errorText}`);
  }
  return res.json();
}

export async function updateReferralApproval(
  referralId: number,
  approved: boolean,
  token: string,
  referralLink?: string
): Promise<{ message: string }> {
  const body: Record<string, unknown> = { referral_id: referralId, approved };
  if (referralLink) {
    body.referral_link = referralLink;
  }
  const res = await fetch(`${API_BASE}/admin/referrals`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to update referral: ${errorText}`);
  }
  return res.json();
}

// Un-archives a referral and resets its validator state (fail counter,
// status, last check), so the next validation run re-checks it from scratch.
export async function restoreAdminReferral(
  referralId: number,
  token: string
): Promise<{ message: string }> {
  const res = await fetch(`${API_BASE}/admin/referrals`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ referral_id: referralId, archived: false }),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to restore referral: ${errorText}`);
  }
  return res.json();
}

// Reject = unapprove + archive with a `rejected:` reason. The row (and its
// click history) stays; Restore is the undo.
export async function rejectAdminReferral(
  referralId: number,
  token: string
): Promise<{ message: string }> {
  const res = await fetch(`${API_BASE}/admin/referrals`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ referral_id: referralId, rejected: true }),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to reject referral: ${errorText}`);
  }
  const data = await res.json();
  // An API deployed before reject existed answers 200 without doing
  // anything, so confirm the server actually rejected it.
  if (data?.message !== 'Referral rejected') {
    throw new Error('Reject is not live on the API yet (backend not deployed).');
  }
  return data;
}

export async function deleteAdminReferral(
  referralId: number,
  token: string
): Promise<{ message: string }> {
  const res = await fetch(`${API_BASE}/admin/referrals?referral_id=${referralId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to delete referral: ${errorText}`);
  }
  return res.json();
}

// Admin Searches
export interface AdminSearch {
  id: number;
  user_id: string;
  credit_score: number;
  income: number;
  length_credit: number;
  created_at: string;
}

export interface AdminSearchesResponse {
  searches: AdminSearch[];
  total: number;
  limit: number;
  offset: number;
}

export async function getAdminSearches(
  token: string,
  limit = 100,
  offset = 0
): Promise<AdminSearchesResponse> {
  const res = await fetch(`${API_BASE}/admin/searches?limit=${limit}&offset=${offset}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to fetch admin searches: ${res.status} ${errorText}`);
  }
  return res.json();
}

// Admin User Lookup
export interface AdminUserData {
  user_id: string;
  records: AdminRecord[];
  searches: AdminSearch[];
  wallet: WalletCard[];
  referrals: AdminReferral[];
}

export async function getAdminUser(
  userId: string,
  token: string
): Promise<AdminUserData> {
  const res = await fetch(`${API_BASE}/admin/user?user_id=${encodeURIComponent(userId)}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to look up user: ${res.status} ${errorText}`);
  }
  return res.json();
}

// Admin Audit Log
export interface AuditLogEntry {
  id: number;
  admin_id: string;
  admin_email?: string;
  action: string;
  entity_type: string;
  entity_id?: number;
  details?: string;
  created_at: string;
}

export interface AdminAuditResponse {
  logs: AuditLogEntry[];
  total: number;
  limit: number;
  offset: number;
}

export async function getAdminAuditLog(
  token: string,
  limit = 100,
  offset = 0
): Promise<AdminAuditResponse> {
  const res = await fetch(`${API_BASE}/admin/audit?limit=${limit}&offset=${offset}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to fetch audit log: ${res.status} ${errorText}`);
  }
  return res.json();
}

// ---------- Comments ----------
// Public thread read is cached ~30s at CloudFront; pass fresh=true (signed-in
// viewers, or right after a write) to bust it.

export type CommentStatus = 'visible' | 'removed' | 'deleted' | 'pending';
export type CommentContentType = 'article' | 'news' | 'card';

export interface CommentAuthor {
  handle: string;
  avatar_seed: string;
  is_admin: boolean;
}

export interface PublicComment {
  id: number;
  parent_id: number | null;
  status: CommentStatus;
  body: string | null;
  // null on tombstones, and on visible comments whose author deleted their account
  author: CommentAuthor | null;
  created_at: string;
}

export class CommentApiError extends Error {
  constructor(message: string, public status: number, public code?: string) {
    super(message);
  }
}

async function commentError(res: Response, fallback: string): Promise<CommentApiError> {
  const data = await res.json().catch(() => null);
  return new CommentApiError(data?.error || fallback, res.status, data?.code);
}

export async function getComments(
  contentType: CommentContentType,
  contentKey: string,
  fresh = false
): Promise<PublicComment[]> {
  const params = new URLSearchParams({ content_type: contentType, content_key: contentKey });
  if (fresh) params.set('_', String(Date.now()));
  const res = await fetch(`${API_BASE}/comments?${params}`, { cache: 'no-store' });
  if (!res.ok) throw await commentError(res, 'Failed to load comments');
  const data = await res.json();
  return data.comments ?? [];
}

export async function postComment(
  input: { content_type: CommentContentType; content_key: string; body: string; parent_id?: number | null },
  token: string
): Promise<{ comment: PublicComment; held_for_review: boolean }> {
  const res = await fetch(`${API_BASE}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(input),
    cache: 'no-store',
  });
  if (!res.ok) throw await commentError(res, 'Failed to post comment');
  return res.json();
}

export async function deleteComment(
  commentId: number,
  token: string
): Promise<{ id: number; status: CommentStatus }> {
  const res = await fetch(`${API_BASE}/comments/${commentId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) throw await commentError(res, 'Failed to delete comment');
  return res.json();
}

export interface AdminComment {
  id: number;
  content_type: string;
  content_key: string;
  parent_id: number | null;
  status: CommentStatus;
  body: string;
  user_id: string | null;
  handle: string | null;
  is_admin: boolean;
  created_at: string;
  moderated_at: string | null;
}

export async function getAdminComments(
  token: string,
  status: 'all' | CommentStatus = 'all',
  limit = 50,
  offset = 0
): Promise<{ comments: AdminComment[]; total: number; pending_count: number }> {
  const params = new URLSearchParams({ status, limit: String(limit), offset: String(offset), _: String(Date.now()) });
  const res = await fetch(`${API_BASE}/admin/comments?${params}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) throw await commentError(res, 'Failed to load comments');
  return res.json();
}

export async function moderateComment(
  commentId: number,
  action: 'approve' | 'remove' | 'restore',
  token: string
): Promise<{ id: number; status: CommentStatus }> {
  const res = await fetch(`${API_BASE}/admin/comments`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ comment_id: commentId, action }),
    cache: 'no-store',
  });
  if (!res.ok) throw await commentError(res, 'Failed to update comment');
  return res.json();
}

export interface InstagramPost {
  path: string;
  image: string;
  postedAt: string;
}

export async function getInstagramPosts(signal: AbortSignal): Promise<InstagramPost[]> {
  const res = await fetchWithRetry(`${API_BASE}/instagram-posts`, { signal }, {
    retries: 1, attemptTimeoutMs: 5000, totalTimeoutMs: 11000,
  });
  if (!res.ok) throw new Error('Unable to load Instagram posts');
  const { posts } = await res.json();
  if (!Array.isArray(posts)) throw new Error('Invalid Instagram feed');
  return posts;
}

// "Stop follow-up emails" link from a one-time follow-up email. The token in
// the link is the credential, so no auth header. Throws on failure so the
// page can tell the visitor it did not save.
export async function stopFollowupEmails(token: string): Promise<void> {
  const res = await fetch(`${API_BASE}/followup-optout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error('Failed to save email preference');
}
