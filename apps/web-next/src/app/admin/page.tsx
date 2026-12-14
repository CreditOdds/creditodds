'use client';

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import CardImage from "@/components/ui/CardImage";
import { useAuth } from "@/auth/AuthProvider";
import { V2Footer } from "@/components/landing-v2/Chrome";
import "../landing.css";
import { ADMIN_USER_IDS } from "@/lib/admin";
import CommentsTab from "./CommentsTab";
import {
  getAdminStats,
  getAdminComments,
  getAdminRecords,
  getAdminReferrals,
  getAdminAuditLog,
  getAdminSearches,
  getAdminUser,
  getAdminGraphs,
  getCardApplyClicksBreakdown,
  getApplyOutcomesBreakdown,
  getStorePageEventStats,
  StorePageEventStat,
  deleteAdminRecord,
  deleteAdminReferral,
  restoreAdminReferral,
  rejectAdminReferral,
  updateReferralApproval,
  createAdminRecord,
  updateAdminRecord,
  AdminStats,
  AdminRecord,
  AdminRecordDetail,
  AdminReferral,
  RiskFlag,
  SubmitterRisk,
  AdminSearch,
  AdminUserData,
  AuditLogEntry,
  AdminGraphsData,
  CardApplyClickBreakdown,
  ApplyOutcomeBreakdown,
  Card
} from "@/lib/api";
import dynamic from "next/dynamic";
import { filterCardCatalog, useCardCatalog } from "@/hooks/useCardCatalog";

const TimeSeriesChart = dynamic(() => import("@/components/charts/TimeSeriesChart"), { ssr: false });
import { NumericFormat } from "react-number-format";
import {
  CheckIcon,
  XMarkIcon,
  TrashIcon,
  EyeIcon,
  EyeSlashIcon,
  ChartBarIcon,
  DocumentTextIcon,
  LinkIcon,
  ClipboardDocumentListIcon,
  PencilIcon,
  PlusCircleIcon,
  MagnifyingGlassIcon,
  UserIcon,
  CreditCardIcon,
  CursorArrowRaysIcon,
  ClipboardDocumentCheckIcon,
  BuildingStorefrontIcon,
  ArrowUturnLeftIcon,
  NoSymbolIcon,
  ChatBubbleLeftRightIcon
} from "@heroicons/react/24/outline";


// Visible tabs after the Apr 2026 condensation:
//   - 'submit' merged into 'records' (toggle button)
//   - 'searches' + 'audit' merged into 'activity' (sub-tab toggle)
//   - 'applyclicks' merged into 'stats' (rendered as a section)
type TabType = 'stats' | 'records' | 'referrals' | 'activity' | 'comments' | 'user' | 'carddata';
type ActivitySection = 'searches' | 'audit';

export default function AdminPage() {
  const { authState, getToken } = useAuth();
  const router = useRouter();
  const [activeTab, setActiveTab] = useState<TabType>('stats');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Data states
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [records, setRecords] = useState<AdminRecord[]>([]);
  const [recordsTotal, setRecordsTotal] = useState(0);
  const [referrals, setReferrals] = useState<AdminReferral[]>([]);
  const [referralsTotal, setReferralsTotal] = useState(0);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [searches, setSearches] = useState<AdminSearch[]>([]);
  const [searchesTotal, setSearchesTotal] = useState(0);
  const [graphData, setGraphData] = useState<AdminGraphsData | null>(null);
  const [graphDays, setGraphDays] = useState(30);
  // Mirror of graphDays for loadData: keeps loadData's identity stable so the
  // auth effect that depends on it doesn't re-run a full reload when the graph
  // period changes (loadGraphs alone handles that).
  const graphDaysRef = useRef(30);
  const [userLookupId, setUserLookupId] = useState('');

  // UI states for condensed tabs
  const [showSubmitPanel, setShowSubmitPanel] = useState(false);
  // Data Points filter: only records the silent risk check is holding.
  const [heldOnly, setHeldOnly] = useState(false);
  const heldOnlyRef = useRef(false);
  const [activitySection, setActivitySection] = useState<ActivitySection>('searches');

  // Processing states
  const [processingId, setProcessingId] = useState<number | null>(null);

  const isAdmin = authState.user && ADMIN_USER_IDS.includes(authState.user.uid);

  // Pending (link-held) comments, for the tab badge. The Comments tab keeps
  // it current after each moderation action.
  const [commentsPending, setCommentsPending] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    (async () => {
      const token = await getToken();
      if (!token) return;
      const data = await getAdminComments(token, 'pending', 1).catch(() => null);
      if (!cancelled && data) setCommentsPending(data.pending_count);
    })();
    return () => {
      cancelled = true;
    };
  }, [isAdmin, getToken]);

  const loadGraphs = async (days: number) => {
    try {
      const token = await getToken();
      if (!token) return;
      const data = await getAdminGraphs(token, days).catch(() => null);
      setGraphData(data);
    } catch (err) {
      console.error("Error loading graphs:", err);
    }
  };

  const handleGraphDaysChange = (days: number) => {
    graphDaysRef.current = days;
    setGraphDays(days);
    loadGraphs(days);
  };

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const token = await getToken();
      if (!token) {
        setError("No auth token available");
        return;
      }

      // Load all data in parallel
      const [statsData, recordsData, referralsData, auditData, searchesData, graphsData] = await Promise.all([
        getAdminStats(token),
        getAdminRecords(token, 100, 0, undefined, heldOnlyRef.current),
        getAdminReferrals(token),
        getAdminAuditLog(token),
        getAdminSearches(token),
        getAdminGraphs(token, graphDaysRef.current).catch(() => null)
      ]);

      setStats(statsData);
      setRecords(recordsData.records);
      setRecordsTotal(recordsData.total);
      setReferrals(referralsData.referrals);
      setReferralsTotal(referralsData.total);
      setAuditLogs(auditData.logs);
      setAuditTotal(auditData.total);
      setSearches(searchesData.searches);
      setSearchesTotal(searchesData.total);
      setGraphData(graphsData);
    } catch (err) {
      console.error("Error loading admin data:", err);
      setError(err instanceof Error ? err.message : "Failed to load data");
    } finally {
      setLoading(false);
    }
  }, [getToken]);

  useEffect(() => {
    if (!authState.isLoading && !authState.isAuthenticated) {
      router.replace("/login");
      return;
    }

    if (authState.isAuthenticated && !isAdmin) {
      router.replace("/");
      return;
    }

    if (authState.isAuthenticated && isAdmin) {
      loadData();
    }
  }, [authState.isAuthenticated, authState.isLoading, isAdmin, router, loadData]);

  const handleDeleteRecord = async (recordId: number) => {
    if (!confirm("Are you sure you want to delete this record?")) return;

    setProcessingId(recordId);
    try {
      const token = await getToken();
      if (!token) return;

      await deleteAdminRecord(recordId, token);
      setRecords(prev => prev.filter(r => r.record_id !== recordId));
      setRecordsTotal(prev => prev - 1);
      if (stats) setStats({ ...stats, total_records: stats.total_records - 1 });
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to delete record");
    } finally {
      setProcessingId(null);
    }
  };

  const handleToggleHeldFilter = async () => {
    const next = !heldOnly;
    try {
      const token = await getToken();
      if (!token) return;
      const data = await getAdminRecords(token, 100, 0, undefined, next);
      heldOnlyRef.current = next;
      setHeldOnly(next);
      setRecords(data.records);
      setRecordsTotal(data.total);
    } catch (err) {
      console.error("Error filtering records:", err);
      setError(err instanceof Error ? err.message : "Failed to filter records");
    }
  };

  // Move a record between published (1), held (0) and rejected (2).
  // Release, hold, reject and undo-reject all go through here.
  const handleSetReview = async (record: AdminRecord, nextReview: 0 | 1 | 2) => {
    setProcessingId(record.record_id);
    try {
      const token = await getToken();
      if (!token) return;
      await updateAdminRecord({ record_id: record.record_id, admin_review: nextReview }, token);
      // The held filter lists admin_review = 0 only.
      const leavesHeldView = heldOnly && nextReview !== 0;
      setRecords(prev =>
        leavesHeldView
          ? prev.filter(r => r.record_id !== record.record_id)
          : prev.map(r => (r.record_id === record.record_id ? { ...r, admin_review: nextReview } : r))
      );
      if (leavesHeldView) setRecordsTotal(prev => prev - 1);
      const heldDelta = (nextReview === 0 ? 1 : 0) - (record.admin_review === 0 ? 1 : 0);
      if (heldDelta !== 0) {
        setStats(prev =>
          prev && typeof prev.held_records === 'number'
            ? { ...prev, held_records: prev.held_records + heldDelta }
            : prev
        );
      }
    } catch (err) {
      console.error("Error updating record review:", err);
      setError(err instanceof Error ? err.message : "Failed to update record");
    } finally {
      setProcessingId(null);
    }
  };

  const handleToggleHold = (record: AdminRecord) =>
    handleSetReview(record, record.admin_review === 0 ? 1 : 0);
  const handleRejectRecord = (record: AdminRecord) => handleSetReview(record, 2);
  // Undo puts a rejected record back in the held queue, awaiting a decision.
  const handleUnrejectRecord = (record: AdminRecord) => handleSetReview(record, 0);

  const handleApproveReferral = async (referralId: number, approve: boolean) => {
    setProcessingId(referralId);
    try {
      const token = await getToken();
      if (!token) return;

      await updateReferralApproval(referralId, approve, token);
      setReferrals(prev =>
        prev.map(r =>
          r.referral_id === referralId ? { ...r, admin_approved: approve ? 1 : 0 } : r
        )
      );
      if (stats) {
        const pendingChange = approve ? -1 : 1;
        setStats({ ...stats, pending_referrals: stats.pending_referrals + pendingChange });
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to update referral");
    } finally {
      setProcessingId(null);
    }
  };

  const handleEditReferral = async (referralId: number, newLink: string) => {
    setProcessingId(referralId);
    try {
      const token = await getToken();
      if (!token) return;

      const referral = referrals.find(r => r.referral_id === referralId);
      if (!referral) return;

      await updateReferralApproval(referralId, !!referral.admin_approved, token, newLink);
      setReferrals(prev =>
        prev.map(r =>
          r.referral_id === referralId ? { ...r, referral_link: newLink } : r
        )
      );
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to update referral link");
    } finally {
      setProcessingId(null);
    }
  };

  const handleRestoreReferral = async (referralId: number) => {
    setProcessingId(referralId);
    try {
      const token = await getToken();
      if (!token) return;

      const referral = referrals.find(r => r.referral_id === referralId);
      await restoreAdminReferral(referralId, token);
      // An unapproved link comes back as pending.
      if (referral && !referral.admin_approved) {
        setStats(prev => (prev ? { ...prev, pending_referrals: prev.pending_referrals + 1 } : prev));
      }
      setReferrals(prev =>
        prev.map(r =>
          r.referral_id === referralId
            ? {
                ...r,
                archived_at: null,
                archived_reason: null,
                validation_status: null,
                validation_consecutive_failures: 0,
                last_validated_at: null,
              }
            : r
        )
      );
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to restore referral");
    } finally {
      setProcessingId(null);
    }
  };

  const handleRejectReferral = async (referralId: number) => {
    setProcessingId(referralId);
    try {
      const token = await getToken();
      if (!token) return;

      const referral = referrals.find(r => r.referral_id === referralId);
      await rejectAdminReferral(referralId, token);
      setReferrals(prev =>
        prev.map(r =>
          r.referral_id === referralId
            ? { ...r, admin_approved: 0, archived_at: new Date().toISOString(), archived_reason: 'rejected: admin' }
            : r
        )
      );
      if (referral && isPendingReferral(referral)) {
        setStats(prev => (prev ? { ...prev, pending_referrals: prev.pending_referrals - 1 } : prev));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to reject referral");
    } finally {
      setProcessingId(null);
    }
  };

  const handleDeleteReferral = async (referralId: number) => {
    if (!confirm("Are you sure you want to delete this referral?")) return;

    setProcessingId(referralId);
    try {
      const token = await getToken();
      if (!token) return;

      const referral = referrals.find(r => r.referral_id === referralId);
      await deleteAdminReferral(referralId, token);
      setReferrals(prev => prev.filter(r => r.referral_id !== referralId));
      setReferralsTotal(prev => prev - 1);
      if (stats) {
        const newStats = { ...stats, total_referrals: stats.total_referrals - 1 };
        if (referral && isPendingReferral(referral)) {
          newStats.pending_referrals = stats.pending_referrals - 1;
        }
        setStats(newStats);
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to delete referral");
    } finally {
      setProcessingId(null);
    }
  };

  const handleUserLookup = (userId: string) => {
    setUserLookupId(userId);
    setActiveTab('user');
    // Submitter links sit far down long lists; start the lookup at the top.
    window.scrollTo({ top: 0 });
  };

  if (authState.isLoading || loading) {
    return (
      <div className="landing-v2 admin-v2">
        <div className="av-terminal">
          <nav className="av-crumbs" aria-label="Breadcrumb">
            <span className="av-crumb-current">Admin</span>
          </nav>
          <span className="av-spacer" />
          <span className="av-term-status">
            <span className="av-status-dot" />
            loading…
          </span>
        </div>
        <div className="av-loading">Loading admin dashboard…</div>
      </div>
    );
  }

  if (!authState.isAuthenticated || !isAdmin) {
    return null;
  }

  const tabs = [
    { id: 'stats' as TabType, name: 'Overview', icon: ChartBarIcon },
    { id: 'records' as TabType, name: 'Data Points', icon: DocumentTextIcon, count: recordsTotal, badge: stats?.held_records || undefined },
    { id: 'referrals' as TabType, name: 'Referrals', icon: LinkIcon, count: referralsTotal, badge: stats?.pending_referrals },
    { id: 'activity' as TabType, name: 'Activity', icon: ClipboardDocumentListIcon },
    { id: 'comments' as TabType, name: 'Comments', icon: ChatBubbleLeftRightIcon, badge: commentsPending },
    { id: 'user' as TabType, name: 'User Lookup', icon: UserIcon },
    { id: 'carddata' as TabType, name: 'Card Data', icon: CreditCardIcon },
  ];

  return (
    <div className="landing-v2 admin-v2" data-tab={activeTab}>
      <div className="av-terminal">
        <nav className="av-crumbs" aria-label="Breadcrumb">
          <span className="av-crumb-current">Admin</span>
        </nav>
        <span className="av-spacer" />
        <span className="av-term-status">
          <span className="av-status-dot" />
          authenticated{authState.user?.email ? ` · ${authState.user.email}` : ''}
        </span>
      </div>

      <main className="av-main">
        <div className="av-wrap">
          <div className="av-snapshot">
            <div className="av-snapshot-row">
              <h1 className="av-snapshot-h1">
                Admin <em>console.</em>
              </h1>
              <div className="av-snapshot-meta">
                records · referrals · users · activity
              </div>
            </div>
          </div>

          {error && (
            <div className="av-banner av-banner-err" role="alert">
              <span>{error}</span>
              <button onClick={loadData}>retry</button>
            </div>
          )}

          <div className="av-tabs" role="tablist">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                role="tab"
                aria-selected={activeTab === tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={'av-tab' + (activeTab === tab.id ? ' active' : '')}
              >
                <tab.icon className="av-tab-icon" />
                {tab.name}
                {tab.count !== undefined && (
                  <span className="av-tab-count">· {tab.count.toLocaleString()}</span>
                )}
                {tab.badge !== undefined && tab.badge > 0 && (
                  <span className="av-tab-badge">{tab.badge} {tab.id === 'records' ? 'held' : 'pending'}</span>
                )}
              </button>
            ))}
          </div>

          {activeTab === 'stats' && stats && (
            <>
              <StatsTab
                stats={stats}
                graphData={graphData}
                graphDays={graphDays}
                onGraphDaysChange={handleGraphDaysChange}
              />
              <ApplyClicksTab />
              <ApplyOutcomesTab />
              <StoreTrafficTab getToken={getToken} />
            </>
          )}
          {activeTab === 'records' && (
            <section className="av-section">
              <div className="av-section-head">
                <div>
                  <h2 className="av-section-h">
                    <DocumentTextIcon className="av-section-h-icon" />
                    All data points
                  </h2>
                  <p className="av-section-sub">
                    {recordsTotal.toLocaleString()} {heldOnly ? 'held' : 'total'} · every stored field is shown; scroll sideways for the full row
                  </p>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    onClick={handleToggleHeldFilter}
                    className="av-btn av-btn-outline"
                    aria-pressed={heldOnly}
                    title="Records the silent risk check kept out of public stats"
                  >
                    <EyeSlashIcon className="av-btn-icon" />
                    {heldOnly ? 'Show all' : `Held only${typeof stats?.held_records === 'number' ? ` (${stats.held_records})` : ''}`}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowSubmitPanel((v) => !v)}
                    className="av-btn av-btn-outline"
                  >
                    <PlusCircleIcon className="av-btn-icon" />
                    {showSubmitPanel ? 'Hide submit form' : 'Submit Record'}
                  </button>
                </div>
              </div>
              {showSubmitPanel && (
                <SubmitRecordTab
                  getToken={getToken}
                  onSuccess={() => {
                    setShowSubmitPanel(false);
                    loadData();
                  }}
                />
              )}
              <RecordsTab
                records={records}
                processingId={processingId}
                onDelete={handleDeleteRecord}
                onReject={handleRejectRecord}
                onUnreject={handleUnrejectRecord}
                onUserClick={handleUserLookup}
                onToggleHold={handleToggleHold}
              />
            </section>
          )}
          {activeTab === 'referrals' && (
            <ReferralsTab
              referrals={referrals}
              total={referralsTotal}
              processingId={processingId}
              onApprove={handleApproveReferral}
              onRestore={handleRestoreReferral}
              onDelete={handleDeleteReferral}
              onReject={handleRejectReferral}
              onEdit={handleEditReferral}
              onUserClick={handleUserLookup}
            />
          )}
          {activeTab === 'activity' && (
            <section className="av-section">
              <div className="av-section-head">
                <h2 className="av-section-h">
                  <ClipboardDocumentListIcon className="av-section-h-icon" />
                  Activity
                </h2>
                <div className="av-pilltabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activitySection === 'searches'}
                    onClick={() => setActivitySection('searches')}
                    className={'av-pilltab' + (activitySection === 'searches' ? ' active' : '')}
                  >
                    <MagnifyingGlassIcon className="av-pilltab-icon" />
                    Searches
                    <span className="av-pilltab-count">{searchesTotal.toLocaleString()}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activitySection === 'audit'}
                    onClick={() => setActivitySection('audit')}
                    className={'av-pilltab' + (activitySection === 'audit' ? ' active' : '')}
                  >
                    <ClipboardDocumentListIcon className="av-pilltab-icon" />
                    Audit Log
                    <span className="av-pilltab-count">{auditTotal.toLocaleString()}</span>
                  </button>
                </div>
              </div>
              {activitySection === 'searches' ? (
                <SearchesTab searches={searches} onUserClick={handleUserLookup} />
              ) : (
                <AuditTab logs={auditLogs} />
              )}
            </section>
          )}
          {activeTab === 'comments' && (
            <CommentsTab getToken={getToken} onUserClick={handleUserLookup} onPendingCountChange={setCommentsPending} />
          )}
          {activeTab === 'user' && (
            <UserLookupTab getToken={getToken} initialUserId={userLookupId} />
          )}
          {activeTab === 'carddata' && (
            <CardDataTab getToken={getToken} onUserClick={handleUserLookup} />
          )}
        </div>
      </main>
      <V2Footer />
    </div>
  );
}

// ============ STATS TAB ============
function toTimeSeries(data: { date: string; count: number }[]): [number, number][] {
  return data.map(d => [new Date(d.date).getTime(), d.count]);
}

const GRAPH_RANGES = [
  { label: '30d', days: 30 },
  { label: '90d', days: 90 },
  { label: '180d', days: 180 },
  { label: '1y', days: 365 },
];

function StatsTab({ stats, graphData, graphDays, onGraphDaysChange }: {
  stats: AdminStats;
  graphData: AdminGraphsData | null;
  graphDays: number;
  onGraphDaysChange: (days: number) => void;
}) {
  const rangeLabel = GRAPH_RANGES.find(r => r.days === graphDays)?.label || `${graphDays}d`;

  return (
    <>
      <section className="av-section">
        <div className="av-section-head">
          <div>
            <h2 className="av-section-h">
              <ChartBarIcon className="av-section-h-icon" />
              Snapshot
            </h2>
            <p className="av-section-sub">live counts across records, referrals, and users.</p>
          </div>
        </div>
        <div className="av-readoff av-readoff-6">
          <div className="av-readoff-cell">
            <div className="av-readoff-k">Records</div>
            <div className="av-readoff-v">{stats.total_records.toLocaleString()}</div>
            <div className="av-readoff-foot">
              {stats.held_records ? `${stats.held_records.toLocaleString()} held` : 'total submitted'}
            </div>
          </div>
          <div className="av-readoff-cell">
            <div className="av-readoff-k">Referrals</div>
            <div className="av-readoff-v">{stats.total_referrals.toLocaleString()}</div>
            <div className="av-readoff-foot">total tracked</div>
          </div>
          <div className="av-readoff-cell">
            <div className="av-readoff-k">Users</div>
            <div className="av-readoff-v">{stats.total_users.toLocaleString()}</div>
            <div className="av-readoff-foot">accounts</div>
          </div>
          <div className={"av-readoff-cell" + (stats.pending_referrals > 0 ? " av-hl" : "")}>
            <div className="av-readoff-k">Pending refs</div>
            <div className={"av-readoff-v" + (stats.pending_referrals > 0 ? " av-warn" : "")}>
              {stats.pending_referrals.toLocaleString()}
            </div>
            <div className="av-readoff-foot">awaiting review</div>
          </div>
          <div className="av-readoff-cell">
            <div className="av-readoff-k">Today</div>
            <div className="av-readoff-v">{stats.records_today.toLocaleString()}</div>
            <div className="av-readoff-foot">records last 24h</div>
          </div>
          <div className="av-readoff-cell">
            <div className="av-readoff-k">This week</div>
            <div className="av-readoff-v">{stats.records_this_week.toLocaleString()}</div>
            <div className="av-readoff-foot">records last 7d</div>
          </div>
        </div>
      </section>

      <section className="av-section">
        <div className="av-section-head">
          <div>
            <h2 className="av-section-h">Activity charts</h2>
            <p className="av-section-sub">daily records and approval searches over the selected window.</p>
          </div>
          <div className="av-range">
            {GRAPH_RANGES.map(range => (
              <button
                key={range.days}
                type="button"
                onClick={() => onGraphDaysChange(range.days)}
                className={'av-range-btn' + (graphDays === range.days ? ' active' : '')}
              >
                {range.label}
              </button>
            ))}
          </div>
        </div>

        {graphData && (
          <div className="av-chart-grid">
            <div className="av-chart-panel">
              <TimeSeriesChart
                title={`Records per Day (Last ${rangeLabel})`}
                series={[{
                  name: "Records",
                  color: "#6d3fe8",
                  data: toTimeSeries(graphData.records_daily),
                }]}
                yAxisTitle="Records"
              />
            </div>
            <div className="av-chart-panel">
              <TimeSeriesChart
                title={`Searches per Day (Last ${rangeLabel})`}
                series={[{
                  name: "Searches",
                  color: "#4a25b5",
                  data: toTimeSeries(graphData.searches_daily),
                }]}
                yAxisTitle="Searches"
              />
            </div>
          </div>
        )}
      </section>

      <section className="av-section">
        <div className="av-section-head">
          <div>
            <h2 className="av-section-h">Top cards by records</h2>
            <p className="av-section-sub">most-submitted cards across the catalog.</p>
          </div>
        </div>
        <div className="av-list">
          {stats.top_cards.map((card, index) => (
            <div key={card.card_name} className="av-list-row">
              <span className="av-list-rank">{index + 1}</span>
              <span>{card.card_name}</span>
              <span className="av-list-num">{card.count.toLocaleString()} records</span>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}

// ============ APPLY CLICKS TAB ============
const APPLY_CLICK_RANGES = [
  { label: '7d', days: 7 },
  { label: '30d', days: 30 },
  { label: '90d', days: 90 },
  { label: '1y', days: 365 },
  { label: 'All', days: 0 },
];

type ApplyClickSortKey = 'total' | 'direct' | 'referral' | 'unique_total';

interface ApplyClickRow {
  cardId: number;
  cardName: string;
  cardImageLink?: string;
  direct: number;
  referral: number;
  total: number;
  unique_total: number;
}

function ApplyClicksTab() {
  const { cards } = useCardCatalog();
  const [periodDays, setPeriodDays] = useState(30);
  // Loading/error/data are derived from the last settled fetch, keyed by the
  // period it was for — no synchronous loading-flag setState in the effect.
  const [fetched, setFetched] = useState<{
    period: number;
    breakdown: Record<number, CardApplyClickBreakdown>;
    error: string | null;
  } | null>(null);
  const [sortKey, setSortKey] = useState<ApplyClickSortKey>('total');

  const settled = fetched !== null && fetched.period === periodDays ? fetched : null;
  const loading = settled === null;
  const breakdown = settled && !settled.error ? settled.breakdown : {};
  const loadError = settled ? settled.error : null;

  useEffect(() => {
    let isMounted = true;
    getCardApplyClicksBreakdown(periodDays)
      .then((data) => {
        if (!isMounted) return;
        setFetched({ period: periodDays, breakdown: data, error: null });
      })
      .catch(() => {
        if (!isMounted) return;
        setFetched({ period: periodDays, breakdown: {}, error: 'Failed to load apply click data' });
      });
    return () => {
      isMounted = false;
    };
  }, [periodDays]);

  const cardsByDbId = new Map<number, Card>();
  for (const card of cards) {
    if (typeof card.db_card_id === 'number') {
      cardsByDbId.set(card.db_card_id, card);
    }
  }

  const rows: ApplyClickRow[] = Object.entries(breakdown).map(([id, counts]) => {
    const dbId = Number(id);
    const card = cardsByDbId.get(dbId);
    return {
      cardId: dbId,
      cardName: card?.card_name ?? `Card #${dbId}`,
      cardImageLink: card?.card_image_link,
      direct: counts.direct,
      referral: counts.referral,
      total: counts.total,
      unique_total: counts.unique_total,
    };
  });

  rows.sort((a, b) => b[sortKey] - a[sortKey] || b.total - a.total);

  const totals = rows.reduce(
    (acc, row) => {
      acc.direct += row.direct;
      acc.referral += row.referral;
      acc.total += row.total;
      acc.unique_total += row.unique_total;
      return acc;
    },
    { direct: 0, referral: 0, total: 0, unique_total: 0 }
  );

  const rangeLabel =
    APPLY_CLICK_RANGES.find((r) => r.days === periodDays)?.label ?? `${periodDays}d`;

  return (
    <section className="av-section">
      <div className="av-section-head">
        <div>
          <h2 className="av-section-h">
            <CursorArrowRaysIcon className="av-section-h-icon" />
            Apply clicks
          </h2>
          <p className="av-section-sub">outbound clicks on card apply buttons, direct vs referral.</p>
        </div>
        <div className="av-range">
          {APPLY_CLICK_RANGES.map((range) => (
            <button
              key={range.days}
              type="button"
              onClick={() => setPeriodDays(range.days)}
              className={'av-range-btn' + (periodDays === range.days ? ' active' : '')}
            >
              {range.label}
            </button>
          ))}
        </div>
      </div>

      <div className="av-readoff av-readoff-4">
        <div className="av-readoff-cell">
          <div className="av-readoff-k">Total clicks</div>
          <div className="av-readoff-v">{totals.total.toLocaleString()}</div>
          <div className="av-readoff-foot">last {rangeLabel}</div>
        </div>
        <div className="av-readoff-cell">
          <div className="av-readoff-k">Unique visitors</div>
          <div className="av-readoff-v">{totals.unique_total.toLocaleString()}</div>
          <div className="av-readoff-foot">deduplicated</div>
        </div>
        <div className="av-readoff-cell">
          <div className="av-readoff-k">Direct</div>
          <div className="av-readoff-v">{totals.direct.toLocaleString()}</div>
          <div className="av-readoff-foot">card apply link</div>
        </div>
        <div className="av-readoff-cell">
          <div className="av-readoff-k">Referral</div>
          <div className="av-readoff-v av-accent">{totals.referral.toLocaleString()}</div>
          <div className="av-readoff-foot">via user referral</div>
        </div>
      </div>

      {loadError && (
        <div className="av-banner av-banner-err" style={{ marginTop: 14 }}>
          {loadError}
        </div>
      )}

      <div className="av-section-head" style={{ marginTop: 24 }}>
        <h3 className="av-section-h" style={{ fontSize: 14 }}>Top cards by apply clicks ({rangeLabel})</h3>
        <span className="av-section-meta">{rows.length} cards</span>
      </div>

      {loading ? (
        <div className="av-tape av-tape-empty">Loading…</div>
      ) : rows.length === 0 ? (
        <div className="av-tape av-tape-empty">No apply clicks recorded in this window.</div>
      ) : (
        <div className="av-tape av-tape-clicks">
          <div className="av-tape-scroll">
            <div className="av-tape-head" style={{ gridTemplateColumns: '32px minmax(220px, 1.6fr) 90px 90px 90px 90px' }}>
              <span>#</span>
              <span>Card</span>
              <button type="button" onClick={() => setSortKey('direct')} className={sortKey === 'direct' ? 'active' : ''}>Direct {sortKey === 'direct' && '↓'}</button>
              <button type="button" onClick={() => setSortKey('referral')} className={sortKey === 'referral' ? 'active' : ''}>Referral {sortKey === 'referral' && '↓'}</button>
              <button type="button" onClick={() => setSortKey('total')} className={sortKey === 'total' ? 'active' : ''}>Total {sortKey === 'total' && '↓'}</button>
              <button type="button" onClick={() => setSortKey('unique_total')} className={sortKey === 'unique_total' ? 'active' : ''}>Unique {sortKey === 'unique_total' && '↓'}</button>
            </div>
            {rows.map((row, index) => (
              <div key={row.cardId} className="av-tape-row" style={{ gridTemplateColumns: '32px minmax(220px, 1.6fr) 90px 90px 90px 90px' }}>
                <span className="av-list-num">{index + 1}</span>
                <div className="av-card-cell">
                  <div className="av-thumb">
                    <CardImage
                      cardImageLink={row.cardImageLink}
                      alt={row.cardName}
                      width={36}
                      height={22}
                    />
                  </div>
                  <div className="av-card-meta">
                    <div className="av-card-name">{row.cardName}</div>
                  </div>
                </div>
                <span>{row.direct.toLocaleString()}</span>
                <span>{row.referral.toLocaleString()}</span>
                <span style={{ fontWeight: 600 }}>{row.total.toLocaleString()}</span>
                <span className="av-mono" style={{ color: 'var(--ink-2)' }}>{row.unique_total.toLocaleString()}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

// ============ APPLY OUTCOMES TAB ============
// Self-reported one-tap outcomes from the post-apply check-in prompt. These
// are anonymous tier-1 signals (deduped one-per-visitor-per-card), separate
// from the full records data points — they gauge the click -> outcome funnel
// and a directional approval rate. Reported rate = approved / (approved +
// denied), ignoring pending / just-looking.
const APPLY_OUTCOME_RANGES = APPLY_CLICK_RANGES;

const OUTCOME_GREEN = '#15803d';

type ApplyOutcomeSortKey = 'total' | 'approved' | 'denied' | 'pending' | 'rate';

interface ApplyOutcomeRow {
  cardId: number;
  cardName: string;
  cardImageLink?: string;
  approved: number;
  denied: number;
  pending: number;
  just_looking: number;
  total: number;
  decided: number;
  // -1 when no decided outcomes yet, so those rows sort below any real rate.
  rate: number;
}

function pct(n: number): string {
  return `${Math.round(n * 100)}%`;
}

function ApplyOutcomesTab() {
  const { cards } = useCardCatalog();
  const [periodDays, setPeriodDays] = useState(30);
  // Same derived-loading pattern as CardApplyClicksTab above.
  const [fetched, setFetched] = useState<{
    period: number;
    breakdown: Record<number, ApplyOutcomeBreakdown>;
    error: string | null;
  } | null>(null);
  const [sortKey, setSortKey] = useState<ApplyOutcomeSortKey>('total');

  const settled = fetched !== null && fetched.period === periodDays ? fetched : null;
  const loading = settled === null;
  const breakdown = settled && !settled.error ? settled.breakdown : {};
  const loadError = settled ? settled.error : null;

  useEffect(() => {
    let isMounted = true;
    getApplyOutcomesBreakdown(periodDays)
      .then((data) => {
        if (!isMounted) return;
        setFetched({ period: periodDays, breakdown: data, error: null });
      })
      .catch(() => {
        if (!isMounted) return;
        setFetched({ period: periodDays, breakdown: {}, error: 'Failed to load apply outcome data' });
      });
    return () => {
      isMounted = false;
    };
  }, [periodDays]);

  const cardsByDbId = new Map<number, Card>();
  for (const card of cards) {
    if (typeof card.db_card_id === 'number') {
      cardsByDbId.set(card.db_card_id, card);
    }
  }

  const rows: ApplyOutcomeRow[] = Object.entries(breakdown).map(([id, counts]) => {
    const dbId = Number(id);
    const card = cardsByDbId.get(dbId);
    const decided = counts.approved + counts.denied;
    return {
      cardId: dbId,
      cardName: card?.card_name ?? `Card #${dbId}`,
      cardImageLink: card?.card_image_link,
      approved: counts.approved,
      denied: counts.denied,
      pending: counts.pending,
      just_looking: counts.just_looking,
      total: counts.total,
      decided,
      rate: decided > 0 ? counts.approved / decided : -1,
    };
  });

  rows.sort((a, b) => b[sortKey] - a[sortKey] || b.total - a.total);

  const totals = rows.reduce(
    (acc, row) => {
      acc.approved += row.approved;
      acc.denied += row.denied;
      acc.pending += row.pending;
      acc.just_looking += row.just_looking;
      acc.total += row.total;
      return acc;
    },
    { approved: 0, denied: 0, pending: 0, just_looking: 0, total: 0 }
  );

  const totalDecided = totals.approved + totals.denied;
  const overallRate = totalDecided > 0 ? totals.approved / totalDecided : null;

  const rangeLabel =
    APPLY_OUTCOME_RANGES.find((r) => r.days === periodDays)?.label ?? `${periodDays}d`;

  const gridCols = '32px minmax(200px, 1.4fr) 72px 72px 72px 72px 72px 84px';

  return (
    <section className="av-section">
      <div className="av-section-head">
        <div>
          <h2 className="av-section-h">
            <ClipboardDocumentCheckIcon className="av-section-h-icon" />
            Apply outcomes
          </h2>
          <p className="av-section-sub">self-reported results from the post-apply check-in prompt. Not full data points.</p>
        </div>
        <div className="av-range">
          {APPLY_OUTCOME_RANGES.map((range) => (
            <button
              key={range.days}
              type="button"
              onClick={() => setPeriodDays(range.days)}
              className={'av-range-btn' + (periodDays === range.days ? ' active' : '')}
            >
              {range.label}
            </button>
          ))}
        </div>
      </div>

      <div className="av-readoff av-readoff-6">
        <div className="av-readoff-cell">
          <div className="av-readoff-k">Responses</div>
          <div className="av-readoff-v">{totals.total.toLocaleString()}</div>
          <div className="av-readoff-foot">last {rangeLabel}</div>
        </div>
        <div className="av-readoff-cell">
          <div className="av-readoff-k">Approved</div>
          <div className="av-readoff-v" style={{ color: OUTCOME_GREEN }}>{totals.approved.toLocaleString()}</div>
          <div className="av-readoff-foot">reported approved</div>
        </div>
        <div className="av-readoff-cell">
          <div className="av-readoff-k">Denied</div>
          <div className="av-readoff-v av-warn">{totals.denied.toLocaleString()}</div>
          <div className="av-readoff-foot">reported denied</div>
        </div>
        <div className="av-readoff-cell">
          <div className="av-readoff-k">Pending</div>
          <div className="av-readoff-v">{totals.pending.toLocaleString()}</div>
          <div className="av-readoff-foot">awaiting decision</div>
        </div>
        <div className="av-readoff-cell">
          <div className="av-readoff-k">Just looking</div>
          <div className="av-readoff-v">{totals.just_looking.toLocaleString()}</div>
          <div className="av-readoff-foot">did not apply</div>
        </div>
        <div className="av-readoff-cell av-hl">
          <div className="av-readoff-k">Approval rate</div>
          <div className="av-readoff-v">{overallRate === null ? '—' : pct(overallRate)}</div>
          <div className="av-readoff-foot">{totalDecided.toLocaleString()} decided</div>
        </div>
      </div>

      {loadError && (
        <div className="av-banner av-banner-err" style={{ marginTop: 14 }}>
          {loadError}
        </div>
      )}

      <div className="av-section-head" style={{ marginTop: 24 }}>
        <h3 className="av-section-h" style={{ fontSize: 14 }}>Outcomes by card ({rangeLabel})</h3>
        <span className="av-section-meta">{rows.length} cards</span>
      </div>

      {loading ? (
        <div className="av-tape av-tape-empty">Loading…</div>
      ) : rows.length === 0 ? (
        <div className="av-tape av-tape-empty">No check-in responses recorded in this window.</div>
      ) : (
        <div className="av-tape">
          <div className="av-tape-scroll">
            <div className="av-tape-head" style={{ gridTemplateColumns: gridCols }}>
              <span>#</span>
              <span>Card</span>
              <button type="button" onClick={() => setSortKey('approved')} className={sortKey === 'approved' ? 'active' : ''}>Appr {sortKey === 'approved' && '↓'}</button>
              <button type="button" onClick={() => setSortKey('denied')} className={sortKey === 'denied' ? 'active' : ''}>Denied {sortKey === 'denied' && '↓'}</button>
              <button type="button" onClick={() => setSortKey('pending')} className={sortKey === 'pending' ? 'active' : ''}>Pend {sortKey === 'pending' && '↓'}</button>
              <span>Look</span>
              <button type="button" onClick={() => setSortKey('total')} className={sortKey === 'total' ? 'active' : ''}>Total {sortKey === 'total' && '↓'}</button>
              <button type="button" onClick={() => setSortKey('rate')} className={sortKey === 'rate' ? 'active' : ''}>Rate {sortKey === 'rate' && '↓'}</button>
            </div>
            {rows.map((row, index) => (
              <div key={row.cardId} className="av-tape-row" style={{ gridTemplateColumns: gridCols }}>
                <span className="av-list-num">{index + 1}</span>
                <div className="av-card-cell">
                  <div className="av-thumb">
                    <CardImage
                      cardImageLink={row.cardImageLink}
                      alt={row.cardName}
                      width={36}
                      height={22}
                    />
                  </div>
                  <div className="av-card-meta">
                    <div className="av-card-name">{row.cardName}</div>
                  </div>
                </div>
                <span style={{ color: row.approved > 0 ? OUTCOME_GREEN : 'var(--muted-2)' }}>{row.approved.toLocaleString()}</span>
                <span style={{ color: row.denied > 0 ? 'var(--warn)' : 'var(--muted-2)' }}>{row.denied.toLocaleString()}</span>
                <span style={{ color: row.pending > 0 ? 'var(--ink)' : 'var(--muted-2)' }}>{row.pending.toLocaleString()}</span>
                <span style={{ color: 'var(--muted-2)' }}>{row.just_looking.toLocaleString()}</span>
                <span style={{ fontWeight: 600 }}>{row.total.toLocaleString()}</span>
                <span className="av-mono" style={{ color: 'var(--ink-2)' }}>{row.decided > 0 ? pct(row.rate) : '—'}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

// ============ STORE TRAFFIC TAB ============
// Visits + affiliate-CTA clicks on the /best-card-for/{slug} store pages.
// Visits are tracked on every store page; affiliate clicks only exist for
// stores that have an affiliate CTA, so per-store CTR = clicks / visits.
const STORE_TRAFFIC_RANGES = APPLY_CLICK_RANGES;

type StoreTrafficSortKey = 'visits' | 'clicks' | 'ctr';
type StoreTrafficAffiliateFilter = 'all' | 'with' | 'without';

interface StoreTrafficRow extends StorePageEventStat {
  ctr: number; // clicks / visits; 0 when no visits
}

function StoreTrafficTab({ getToken }: { getToken: () => Promise<string | null> }) {
  const [periodDays, setPeriodDays] = useState(7);
  // Same derived-loading pattern as CardApplyClicksTab above.
  const [fetched, setFetched] = useState<{
    period: number;
    stats: StorePageEventStat[];
    error: string | null;
  } | null>(null);
  const [sortKey, setSortKey] = useState<StoreTrafficSortKey>('visits');
  const [affiliateFilter, setAffiliateFilter] = useState<StoreTrafficAffiliateFilter>('all');

  const settled = fetched !== null && fetched.period === periodDays ? fetched : null;
  const loading = settled === null;
  const stats = settled && !settled.error ? settled.stats : [];
  const loadError = settled ? settled.error : null;

  useEffect(() => {
    let isMounted = true;
    getToken()
      .then((token) => {
        if (!token) throw new Error('no token');
        return getStorePageEventStats(token, periodDays);
      })
      .then((data) => {
        if (!isMounted) return;
        setFetched({
          period: periodDays,
          stats: data.stores,
          error: null,
        });
      })
      .catch(() => {
        if (!isMounted) return;
        setFetched({
          period: periodDays,
          stats: [],
          error: 'Failed to load store traffic data',
        });
      });
    return () => {
      isMounted = false;
    };
  }, [periodDays, getToken]);

  const rows: StoreTrafficRow[] = stats.map((s) => ({
    ...s,
    ctr: s.visits > 0 ? s.clicks / s.visits : 0,
  })).filter((row) => {
    if (affiliateFilter === 'with') return row.hasAffiliate;
    if (affiliateFilter === 'without') return !row.hasAffiliate;
    return true;
  });

  rows.sort((a, b) => b[sortKey] - a[sortKey] || b.visits - a.visits);

  const totals = rows.reduce(
    (acc, row) => {
      acc.visits += row.visits;
      acc.clicks += row.clicks;
      return acc;
    },
    { visits: 0, clicks: 0 }
  );
  const overallCtr = totals.visits > 0 ? totals.clicks / totals.visits : 0;

  const rangeLabel =
    STORE_TRAFFIC_RANGES.find((r) => r.days === periodDays)?.label ?? `${periodDays}d`;

  return (
    <section className="av-section">
      <div className="av-section-head">
        <div>
          <h2 className="av-section-h">
            <BuildingStorefrontIcon className="av-section-h-icon" />
            Store page traffic
          </h2>
          <p className="av-section-sub">visits + affiliate-link clicks on /best-card-for store pages.</p>
        </div>
        <div className="av-range">
          {STORE_TRAFFIC_RANGES.map((range) => (
            <button
              key={range.days}
              type="button"
              onClick={() => setPeriodDays(range.days)}
              className={'av-range-btn' + (periodDays === range.days ? ' active' : '')}
            >
              {range.label}
            </button>
          ))}
        </div>
      </div>

      <div className="av-readoff av-readoff-4">
        <div className="av-readoff-cell">
          <div className="av-readoff-k">Total visits</div>
          <div className="av-readoff-v">{totals.visits.toLocaleString()}</div>
          <div className="av-readoff-foot">last {rangeLabel}</div>
        </div>
        <div className="av-readoff-cell">
          <div className="av-readoff-k">Affiliate clicks</div>
          <div className="av-readoff-v av-accent">{totals.clicks.toLocaleString()}</div>
          <div className="av-readoff-foot">outbound CTA</div>
        </div>
        <div className="av-readoff-cell">
          <div className="av-readoff-k">Click-through rate</div>
          <div className="av-readoff-v">{pct(overallCtr)}</div>
          <div className="av-readoff-foot">clicks / visits</div>
        </div>
        <div className="av-readoff-cell">
          <div className="av-readoff-k">Stores tracked</div>
          <div className="av-readoff-v">{rows.length.toLocaleString()}</div>
          <div className="av-readoff-foot">with activity</div>
        </div>
      </div>

      {loadError && (
        <div className="av-banner av-banner-err" style={{ marginTop: 14 }}>
          {loadError}
        </div>
      )}

      <div className="av-section-head" style={{ marginTop: 24 }}>
        <div>
          <h3 className="av-section-h" style={{ fontSize: 14 }}>Stores by traffic ({rangeLabel})</h3>
          <span className="av-section-meta">{rows.length} stores</span>
        </div>
        <div className="av-range" aria-label="Filter stores by affiliate link status">
          {([
            ['all', 'All pages'],
            ['with', 'Affiliate link'],
            ['without', 'No affiliate link'],
          ] as const).map(([value, label]) => (
            <button
              key={value}
              type="button"
              onClick={() => setAffiliateFilter(value)}
              className={'av-range-btn' + (affiliateFilter === value ? ' active' : '')}
              aria-pressed={affiliateFilter === value}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {loading ? (
        <div className="av-tape av-tape-empty">Loading…</div>
      ) : rows.length === 0 ? (
        <div className="av-tape av-tape-empty">No store page activity matches this filter.</div>
      ) : (
        <div className="av-tape">
          <div className="av-tape-scroll">
            <div className="av-tape-head" style={{ gridTemplateColumns: '32px minmax(200px, 1.6fr) 100px 90px 90px 80px' }}>
              <span>#</span>
              <span>Store</span>
              <span>Affiliate</span>
              <button type="button" onClick={() => setSortKey('visits')} className={sortKey === 'visits' ? 'active' : ''}>Visits {sortKey === 'visits' && '↓'}</button>
              <button type="button" onClick={() => setSortKey('clicks')} className={sortKey === 'clicks' ? 'active' : ''}>Clicks {sortKey === 'clicks' && '↓'}</button>
              <button type="button" onClick={() => setSortKey('ctr')} className={sortKey === 'ctr' ? 'active' : ''}>CTR {sortKey === 'ctr' && '↓'}</button>
            </div>
            {rows.map((row, index) => (
              <div key={row.slug} className="av-tape-row" style={{ gridTemplateColumns: '32px minmax(200px, 1.6fr) 100px 90px 90px 80px' }}>
                <span className="av-list-num">{index + 1}</span>
                <div className="av-card-meta">
                  <a
                    href={`/best-card-for/${row.slug}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="av-card-name"
                    style={{ textDecoration: 'none' }}
                  >
                    {row.slug}
                  </a>
                </div>
                <span style={{ color: row.hasAffiliate ? OUTCOME_GREEN : 'var(--muted-2)' }}>
                  {row.hasAffiliate ? 'Linked' : 'None'}
                </span>
                <span style={{ fontWeight: 600 }}>{row.visits.toLocaleString()}</span>
                <span className="av-accent">{row.clicks.toLocaleString()}</span>
                <span className="av-mono" style={{ color: 'var(--ink-2)' }}>{pct(row.ctr)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

// ============ RECORDS TAB ============
// REASON_DENIED_CODES in apps/api/src/handlers/user-records.js.
const REASON_DENIED_OPTIONS: ReadonlyArray<{ code: string; label: string }> = [
  { code: 'not_specified', label: "Issuer didn't say" },
  { code: 'too_many_inquiries', label: 'Too many recent inquiries' },
  { code: 'too_many_recent_accounts', label: 'Too many recently opened accounts' },
  { code: 'length_of_credit_too_short', label: 'Credit history too short' },
  { code: 'too_few_accounts', label: 'Too few established accounts' },
  { code: 'credit_score_too_low', label: 'Credit score too low' },
  { code: 'high_utilization', label: 'High utilization / too much revolving debt' },
  { code: 'too_much_credit_with_issuer', label: 'Too much credit already with this issuer' },
  { code: 'no_issuer_relationship', label: 'No existing relationship with the issuer' },
  { code: 'income_too_low', label: 'Income too low' },
  { code: 'recent_delinquency', label: 'Recent delinquency or late payment' },
  { code: 'bankruptcy_or_public_record', label: 'Bankruptcy or public record' },
  { code: 'other', label: 'Other' },
];

// credit_score_source is stored as an int. Same legend as the submit form and
// the /records API: 0 FICO (unspecified bureau), 1 Experian, 2 TransUnion,
// 3 Equifax, 4 VantageScore (which is what Credit Karma reports).
const SCORE_SOURCE_SHORT: Record<number, string> = {
  0: 'FICO',
  1: 'EX',
  2: 'TU',
  3: 'EQ',
  4: 'Vantage',
};

const DENIAL_CODE_LABEL = new Map(REASON_DENIED_OPTIONS.map((o) => [o.code, o.label]));

// Empty cells read as an explicit blank rather than a gap, so a missing value
// is distinguishable from a rendering bug. Matches the public records table.
const BLANK = '—';

function num(value: number | null | undefined): string {
  return value == null ? BLANK : value.toLocaleString();
}

function money(value: number | null | undefined): string {
  return value == null ? BLANK : `$${value.toLocaleString()}`;
}

// "2026-07-01T00:00:00.000Z" → "2026-07". date_applied is month precision, so
// rendering it through toLocaleDateString would invent a day and, worse, shift
// the month backwards in timezones behind UTC.
function monthOnly(value: string | null | undefined): string {
  if (!value) return BLANK;
  const m = String(value).match(/^(\d{4})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}` : BLANK;
}

// Deliberately the same column set and widths the tab has always had. Showing
// every field as its own column needs ~13 of them, which forces sideways
// scrolling and makes the tab unreadable, so the remaining fields go into
// labelled lines underneath: rows get taller, never wider.
const DP_COLUMNS = 'minmax(220px, 1.6fr) 70px 110px 90px minmax(180px, 1.4fr) 90px 104px';

// One labelled value on the detail lines. Kept flush and low-contrast so the
// primary columns above still carry the row.
function DpField({ label, value, mono }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <span style={{ display: 'inline-flex', gap: 5, alignItems: 'baseline', whiteSpace: 'nowrap' }}>
      <span style={{ color: 'var(--muted)', fontSize: 10.5, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
        {label}
      </span>
      <span className={mono ? 'av-mono' : undefined} style={{ color: 'var(--ink)' }}>{value}</span>
    </span>
  );
}

const DP_DETAIL_ROW: React.CSSProperties = {
  gridColumn: '1 / -1',
  display: 'flex',
  flexWrap: 'wrap',
  gap: '4px 14px',
  alignItems: 'baseline',
  fontSize: 11.5,
};

// Risk signals from apps/api/src/lib/record-risk.js. Admin-only: never show
// these to submitters, or they learn which numbers to fake.
function RiskFlagPills({ flags }: { flags: RiskFlag[] }) {
  return (
    <>
      {flags.map((f) => (
        <span
          key={f.code}
          className={'av-pill ' + (f.weight >= 2 ? 'av-pill-den' : 'av-pill-arch')}
          title={`${f.code} (+${f.weight})`}
        >
          {f.label}
        </span>
      ))}
    </>
  );
}

function SubmitterRiskSummary({ risk }: { risk: SubmitterRisk }) {
  const firstSeen = risk.first_seen_at ? new Date(risk.first_seen_at).toLocaleDateString() : null;
  const unpublished = [
    risk.held_count > 0 ? `${risk.held_count} held` : null,
    (risk.rejected_count ?? 0) > 0 ? `${risk.rejected_count} rejected` : null,
  ].filter(Boolean);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
      <span className="av-mono" style={{ color: 'var(--ink-2)', fontSize: 11 }}>
        {firstSeen ? `first seen ${firstSeen}` : 'no prior activity'}
        {' · '}
        {risk.record_count} record{risk.record_count === 1 ? '' : 's'}
        {unpublished.length > 0 ? ` (${unpublished.join(', ')})` : ''}
      </span>
      {risk.flags.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          <RiskFlagPills flags={risk.flags} />
        </div>
      )}
    </div>
  );
}

// admin_review: 1 = published, 0 = held, 2 = rejected.
const REVIEW_HELD = 0;
const REVIEW_REJECTED = 2;

function isRejectedReferral(r: Pick<AdminReferral, 'archived_reason'>): boolean {
  return typeof r.archived_reason === 'string' && r.archived_reason.startsWith('rejected:');
}

// Awaiting a decision: not approved, not archived (rejected or otherwise).
function isPendingReferral(r: Pick<AdminReferral, 'admin_approved' | 'archived_at'>): boolean {
  return !r.admin_approved && !r.archived_at;
}

// Only the non-published states carry information; published shows nothing.
function ReviewPill({ review }: { review?: number }) {
  if (review === REVIEW_HELD) {
    return <span className="av-pill av-pill-pen" title="Stored, but kept out of public stats until released">Held</span>;
  }
  if (review === REVIEW_REJECTED) {
    return <span className="av-pill av-pill-den" title="Rejected: kept, never shown in public stats. The submitter is not told.">Rejected</span>;
  }
  return null;
}

// Submitter id that opens the User Lookup tab. Null ids render as plain text.
function SubmitterLink({
  submitterId,
  onUserClick,
  fallback = 'Unknown',
  style,
}: {
  submitterId: string | null | undefined;
  onUserClick: (userId: string) => void;
  fallback?: string;
  style?: React.CSSProperties;
}) {
  const base: React.CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'block', maxWidth: '100%', ...style };
  if (!submitterId) return <span className="av-mono" style={base}>{fallback}</span>;
  return (
    <button
      type="button"
      onClick={() => onUserClick(submitterId)}
      className="av-link av-mono"
      style={{ ...base, textAlign: 'left', padding: 0, background: 'none', border: 0, cursor: 'pointer' }}
      title="Open in User Lookup"
    >
      {submitterId}
    </button>
  );
}

function RecordsTab({
  records,
  processingId,
  onDelete,
  onToggleHold,
  onReject,
  onUnreject,
  onUserClick
}: {
  records: AdminRecord[];
  processingId: number | null;
  onDelete: (id: number) => void;
  onToggleHold: (record: AdminRecord) => void;
  onReject: (record: AdminRecord) => void;
  onUnreject: (record: AdminRecord) => void;
  onUserClick: (userId: string) => void;
}) {
  return (
    <div className="av-tape">
      <div className="av-tape-scroll">
        <div className="av-tape-head" style={{ gridTemplateColumns: DP_COLUMNS }}>
          <span>Card</span>
          <span>Score</span>
          <span>Income</span>
          <span>Result</span>
          <span>Submitter</span>
          <span>Submitted</span>
          <span />
        </div>
        {records.length === 0 ? (
          <div className="av-tape-empty">No data points yet.</div>
        ) : records.map((record) => {
          const denied = !record.result;
          const codeLabel = record.reason_denied_code
            ? DENIAL_CODE_LABEL.get(record.reason_denied_code) ?? record.reason_denied_code
            : null;
          return (
            <div
              key={record.record_id}
              className="av-tape-row"
              style={{ gridTemplateColumns: DP_COLUMNS, rowGap: 7, alignItems: 'start' }}
            >
              <div className="av-card-cell">
                <div className="av-thumb">
                  <CardImage cardImageLink={record.card_image_link} alt={record.card_name} fill className="object-contain" sizes="48px" />
                </div>
                <div className="av-card-meta">
                  <div className="av-card-name">{record.card_name}</div>
                  <div className="av-card-issuer">{record.bank}</div>
                </div>
              </div>
              <span>
                {record.credit_score}
                {record.credit_score_source != null && (
                  <span style={{ color: 'var(--muted)', fontSize: 10.5, marginLeft: 4 }}>
                    {SCORE_SOURCE_SHORT[record.credit_score_source] ?? record.credit_score_source}
                  </span>
                )}
              </span>
              <span>{money(record.listed_income)}</span>
              <span>
                <span className={'av-pill ' + (record.result ? 'av-pill-app' : 'av-pill-den')}>
                  {record.result ? 'Approved' : 'Denied'}
                </span>
              </span>
              <div style={{ minWidth: 0 }}>
                <SubmitterLink submitterId={record.submitter_id} onUserClick={onUserClick} />
                {record.submitter_ip_address && <div className="av-mono">{record.submitter_ip_address}</div>}
              </div>
              <span className="av-mono">{new Date(record.submit_datetime).toLocaleDateString()}</span>
              <div className="av-row-actions">
                {record.admin_review === REVIEW_REJECTED ? (
                  <button
                    type="button"
                    onClick={() => onUnreject(record)}
                    disabled={processingId === record.record_id}
                    className="av-row-action-btn"
                    title="Undo reject (back to held)"
                    aria-label="Undo reject"
                  >
                    <ArrowUturnLeftIcon />
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => onToggleHold(record)}
                      disabled={processingId === record.record_id}
                      className={'av-row-action-btn' + (record.admin_review === 0 ? ' av-action-approve' : '')}
                      title={record.admin_review === 0 ? 'Release into public stats' : 'Hold out of public stats'}
                      aria-label={record.admin_review === 0 ? 'Release record' : 'Hold record'}
                    >
                      {record.admin_review === 0 ? <EyeIcon /> : <EyeSlashIcon />}
                    </button>
                    <button
                      type="button"
                      onClick={() => onReject(record)}
                      disabled={processingId === record.record_id}
                      className="av-row-action-btn av-action-danger"
                      title="Reject (keep it, never publish it)"
                      aria-label="Reject record"
                    >
                      <NoSymbolIcon />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => onDelete(record.record_id)}
                  disabled={processingId === record.record_id}
                  className="av-row-action-btn av-action-danger"
                  title="Delete"
                >
                  <TrashIcon />
                </button>
              </div>

              {/* Everything the columns above don't carry. Always rendered, with
                  explicit blanks, so a missing value is visibly missing rather
                  than silently absent from the row. */}
              <div style={DP_DETAIL_ROW}>
                <DpField label="Applied" value={monthOnly(record.date_applied)} mono />
                <DpField label="History" value={record.length_credit == null ? BLANK : `${record.length_credit}y`} />
                {/* Approvals only: the importer refuses a starting limit on a denial. */}
                <DpField label="Start limit" value={denied ? BLANK : money(record.starting_credit_limit)} />
                <DpField label="Open cards" value={num(record.total_open_cards)} />
                <DpField
                  label="Inq 3/12/24"
                  mono
                  value={[record.inquiries_3, record.inquiries_12, record.inquiries_24]
                    .map((v) => (v == null ? BLANK : v))
                    .join('/')}
                />
                {/* bank_customer arrives as 0/1 from MySQL, not a boolean. */}
                <DpField label="Bank cust" value={record.bank_customer ? 'Yes' : 'No'} />
                <DpField label="Record" value={record.record_id} mono />
                {/* admin_review is 1 for every auto-published record, so only
                    held (0) and rejected (2) carry information. */}
                <ReviewPill review={record.admin_review} />
              </div>

              {record.risk_flags && record.risk_flags.length > 0 && (
                <div style={DP_DETAIL_ROW}>
                  <RiskFlagPills flags={record.risk_flags} />
                </div>
              )}

              {denied && (
                <div style={DP_DETAIL_ROW}>
                  <span className="av-pill av-pill-den" style={{ flex: '0 0 auto' }}>
                    {codeLabel ?? 'No code'}
                  </span>
                  <span style={{ color: record.reason_denied ? 'var(--ink)' : 'var(--muted)' }}>
                    {record.reason_denied || 'No issuer reason recorded'}
                  </span>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ============ REFERRALS TAB ============
function ReferralsTab({
  referrals,
  total,
  processingId,
  onApprove,
  onRestore,
  onDelete,
  onReject,
  onEdit,
  onUserClick
}: {
  referrals: AdminReferral[];
  total: number;
  processingId: number | null;
  onApprove: (id: number, approve: boolean) => void;
  onRestore: (id: number) => void;
  onDelete: (id: number) => void;
  onReject: (id: number) => void;
  onEdit: (id: number, newLink: string) => void;
  onUserClick: (userId: string) => void;
}) {
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editValue, setEditValue] = useState('');

  return (
    <section className="av-section">
      <div className="av-section-head">
        <div>
          <h2 className="av-section-h">
            <LinkIcon className="av-section-h-icon" />
            All referrals
          </h2>
          <p className="av-section-sub">{total.toLocaleString()} total · pending rows highlighted.</p>
        </div>
      </div>
      <div className="av-tape">
        <div className="av-tape-scroll">
          <div className="av-tape-head" style={{ gridTemplateColumns: 'minmax(180px, 1.2fr) minmax(200px, 1.6fr) 100px 120px 110px minmax(200px, 1.2fr) 90px 100px' }}>
            <span>Card</span>
            <span>Referral link</span>
            <span>Status</span>
            <span>Validation</span>
            <span>Stats</span>
            <span>Submitter</span>
            <span>Date</span>
            <span />
          </div>
          {referrals.length === 0 ? (
            <div className="av-tape-empty">No referrals.</div>
          ) : referrals.map((referral) => (
            <div
              key={referral.referral_id}
              className={'av-tape-row' + (isPendingReferral(referral) ? ' av-tape-pending' : '')}
              style={{ gridTemplateColumns: 'minmax(180px, 1.2fr) minmax(200px, 1.6fr) 100px 120px 110px minmax(200px, 1.2fr) 90px 100px' }}
            >
              <div className="av-card-cell">
                <div className="av-thumb">
                  <CardImage cardImageLink={referral.card_image_link} alt={referral.card_name} fill className="object-contain" sizes="48px" />
                </div>
                <div className="av-card-meta">
                  <div className="av-card-name">{referral.card_name}</div>
                  <div className="av-card-issuer">{referral.bank}</div>
                </div>
              </div>
              <div>
                {editingId === referral.referral_id ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <input
                      type="text"
                      value={editValue}
                      onChange={(e) => setEditValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          onEdit(referral.referral_id, editValue);
                          setEditingId(null);
                        } else if (e.key === 'Escape') {
                          setEditingId(null);
                        }
                      }}
                      className="av-input"
                      style={{ padding: '5px 10px', fontSize: 12 }}
                      autoFocus
                    />
                    <button
                      type="button"
                      onClick={() => {
                        onEdit(referral.referral_id, editValue);
                        setEditingId(null);
                      }}
                      className="av-row-action-btn av-action-approve"
                      title="Save"
                    >
                      <CheckIcon />
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingId(null)}
                      className="av-row-action-btn"
                      title="Cancel"
                    >
                      <XMarkIcon />
                    </button>
                  </div>
                ) : (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
                    <a
                      href={referral.referral_link}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="av-link"
                      style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: 1 }}
                    >
                      {referral.referral_link}
                    </a>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingId(referral.referral_id);
                        setEditValue(referral.referral_link);
                      }}
                      className="av-row-action-btn av-action-edit"
                      title="Edit referral link"
                    >
                      <PencilIcon />
                    </button>
                  </div>
                )}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {isRejectedReferral(referral) ? (
                  <span className="av-pill av-pill-den" title="Rejected: kept, never served. The submitter is not told.">Rejected</span>
                ) : (
                  <span className={'av-pill ' + (referral.admin_approved ? 'av-pill-app' : 'av-pill-pen')}>
                    {referral.admin_approved ? 'Approved' : 'Pending'}
                  </span>
                )}
                {referral.archived_at && !isRejectedReferral(referral) && (
                  <span className="av-pill av-pill-arch">
                    {referral.archived_reason?.startsWith('auto:') ? 'Auto-archived'
                      : referral.archived_reason?.startsWith('dismissed-auto:') ? 'Auto-archived (dismissed)'
                      : 'Archived'}
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {referral.validation_status ? (
                  <span className={'av-pill ' + (referral.validation_status === 'valid' ? 'av-pill-app' : 'av-pill-den')}>
                    {referral.validation_status}
                  </span>
                ) : (
                  <span className="av-mono" style={{ color: 'var(--ink-2)', fontSize: 11 }}>not checked</span>
                )}
                {(referral.validation_consecutive_failures ?? 0) > 0 && (
                  <span className="av-mono" style={{ color: '#b91c1c', fontSize: 11 }}>
                    {referral.validation_consecutive_failures} fail{referral.validation_consecutive_failures === 1 ? '' : 's'}
                  </span>
                )}
                {referral.last_validated_at && (
                  <span className="av-mono" style={{ color: 'var(--ink-2)', fontSize: 11 }}>
                    {new Date(referral.last_validated_at).toLocaleDateString()}
                  </span>
                )}
              </div>
              <div className="av-mono" style={{ color: 'var(--ink-2)' }}>
                <div>{referral.impressions} views</div>
                <div>{referral.clicks} clicks{typeof referral.unique_clicks === 'number' ? ` (${referral.unique_clicks} uniq)` : ''}</div>
              </div>
              <div style={{ minWidth: 0 }}>
                <SubmitterLink submitterId={referral.submitter_id} onUserClick={onUserClick} />
                {referral.submitter_risk && <SubmitterRiskSummary risk={referral.submitter_risk} />}
              </div>
              <span className="av-mono">{new Date(referral.submit_datetime).toLocaleDateString()}</span>
              <div className="av-row-actions">
                {referral.archived_at ? null : !referral.admin_approved ? (
                  <button
                    type="button"
                    onClick={() => onApprove(referral.referral_id, true)}
                    disabled={processingId === referral.referral_id}
                    className="av-row-action-btn av-action-approve"
                    title="Approve"
                  >
                    <CheckIcon />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => onApprove(referral.referral_id, false)}
                    disabled={processingId === referral.referral_id}
                    className="av-row-action-btn"
                    title="Unapprove"
                  >
                    <XMarkIcon />
                  </button>
                )}
                {referral.archived_at && (
                  <button
                    type="button"
                    onClick={() => onRestore(referral.referral_id)}
                    disabled={processingId === referral.referral_id}
                    className="av-row-action-btn av-action-approve"
                    title={isRejectedReferral(referral) ? 'Undo reject (back to pending)' : 'Restore (un-archive and reset link checks)'}
                    aria-label="Restore referral"
                  >
                    <ArrowUturnLeftIcon />
                  </button>
                )}
                {!referral.archived_at && (
                  <button
                    type="button"
                    onClick={() => onReject(referral.referral_id)}
                    disabled={processingId === referral.referral_id}
                    className="av-row-action-btn av-action-danger"
                    title="Reject (keep it, never serve it)"
                    aria-label="Reject referral"
                  >
                    <NoSymbolIcon />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onDelete(referral.referral_id)}
                  disabled={processingId === referral.referral_id}
                  className="av-row-action-btn av-action-danger"
                  title="Delete"
                >
                  <TrashIcon />
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

// ============ SEARCHES TAB ============
function SearchesTab({
  searches,
  onUserClick
}: {
  searches: AdminSearch[];
  onUserClick: (userId: string) => void;
}) {
  return (
    <div className="av-tape">
      <div className="av-tape-scroll">
        <div className="av-tape-head" style={{ gridTemplateColumns: 'minmax(180px, 1.4fr) 110px 110px 110px 160px' }}>
          <span>User ID</span>
          <span>Credit Score</span>
          <span>Income</span>
          <span>Credit Length</span>
          <span>Date</span>
        </div>
        {searches.length === 0 ? (
          <div className="av-tape-empty">No approval searches yet.</div>
        ) : searches.map((search) => (
          <div key={search.id} className="av-tape-row" style={{ gridTemplateColumns: 'minmax(180px, 1.4fr) 110px 110px 110px 160px' }}>
            <button type="button" onClick={() => onUserClick(search.user_id)} className="av-link av-mono" style={{ textAlign: 'left', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {search.user_id}
            </button>
            <span>{search.credit_score}</span>
            <span>${search.income?.toLocaleString()}</span>
            <span>{search.length_credit} years</span>
            <span className="av-mono">{new Date(search.created_at).toLocaleString()}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ============ USER LOOKUP TAB ============
function UserLookupTab({
  getToken,
  initialUserId
}: {
  getToken: () => Promise<string | null>;
  initialUserId: string;
}) {
  const [userId, setUserId] = useState(initialUserId);
  const [userData, setUserData] = useState<AdminUserData | null>(null);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupError, setLookupError] = useState('');

  // Stable lookup runner (doesn't close over the userId input state) so the
  // initialUserId effect can list it as a dependency without re-firing on
  // every keystroke in the UID field.
  const runLookup = useCallback(async (lookupId: string) => {
    if (!lookupId.trim()) return;

    setLookupLoading(true);
    setLookupError('');
    setUserData(null);

    try {
      const token = await getToken();
      if (!token) {
        setLookupError('No auth token');
        return;
      }
      const data = await getAdminUser(lookupId.trim(), token);
      setUserData(data);
    } catch (err) {
      setLookupError(err instanceof Error ? err.message : 'Failed to look up user');
    } finally {
      setLookupLoading(false);
    }
  }, [getToken]);

  useEffect(() => {
    if (initialUserId) {
      setUserId(initialUserId);
      runLookup(initialUserId);
    }
  }, [initialUserId, runLookup]);

  const doLookup = () => runLookup(userId);

  return (
    <>
      <section className="av-section">
        <div className="av-section-head">
          <div>
            <h2 className="av-section-h">
              <UserIcon className="av-section-h-icon" />
              User lookup
            </h2>
            <p className="av-section-sub">Find a user by Firebase UID. Returns wallet, records, searches, and referrals.</p>
          </div>
        </div>
        <div className="av-panel">
          <div style={{ display: 'flex', gap: 10 }}>
            <input
              type="text"
              value={userId}
              onChange={(e) => setUserId(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && doLookup()}
              placeholder="Firebase UID…"
              className="av-input av-input-mono"
            />
            <button
              type="button"
              onClick={() => doLookup()}
              disabled={lookupLoading || !userId.trim()}
              className="av-btn av-btn-primary"
            >
              {lookupLoading ? 'Loading…' : 'Look up'}
            </button>
          </div>
          {lookupError && (
            <div className="av-banner av-banner-err" style={{ marginTop: 10 }}>
              {lookupError}
            </div>
          )}
        </div>
      </section>

      {userData && (
        <>
          <section className="av-section">
            <div className="av-section-head">
              <h3 className="av-section-h" style={{ fontSize: 14 }}>Wallet</h3>
              <span className="av-section-meta">{userData.wallet.length} cards</span>
            </div>
            <div className="av-tape">
              <div className="av-tape-scroll">
                <div className="av-tape-head" style={{ gridTemplateColumns: 'minmax(220px, 2fr) 1fr 100px 110px' }}>
                  <span>Card</span>
                  <span>Bank</span>
                  <span>Acquired</span>
                  <span>Added</span>
                </div>
                {userData.wallet.length === 0 ? (
                  <div className="av-tape-empty">No cards in wallet.</div>
                ) : userData.wallet.map((card) => (
                  <div key={card.id} className="av-tape-row" style={{ gridTemplateColumns: 'minmax(220px, 2fr) 1fr 100px 110px' }}>
                    <div className="av-card-cell">
                      <div className="av-thumb">
                        <CardImage cardImageLink={card.card_image_link} alt={card.card_name} fill className="object-contain" sizes="48px" />
                      </div>
                      <div className="av-card-name">{card.card_name}</div>
                    </div>
                    <span className="av-mono">{card.bank}</span>
                    <span className="av-mono">
                      {card.acquired_month && card.acquired_year ? `${card.acquired_month}/${card.acquired_year}` : '—'}
                    </span>
                    <span className="av-mono">{new Date(card.created_at).toLocaleDateString()}</span>
                  </div>
                ))}
              </div>
            </div>
          </section>

          <section className="av-section">
            <div className="av-section-head">
              <h3 className="av-section-h" style={{ fontSize: 14 }}>Records</h3>
              <span className="av-section-meta">{userData.records.length} entries</span>
            </div>
            <div className="av-tape">
              <div className="av-tape-scroll">
                <div className="av-tape-head" style={{ gridTemplateColumns: 'minmax(220px, 1.6fr) 70px 110px 90px 110px' }}>
                  <span>Card</span>
                  <span>Score</span>
                  <span>Income</span>
                  <span>Result</span>
                  <span>Date</span>
                </div>
                {userData.records.length === 0 ? (
                  <div className="av-tape-empty">No records.</div>
                ) : userData.records.map((record) => (
                  <div key={record.record_id} className="av-tape-row" style={{ gridTemplateColumns: 'minmax(220px, 1.6fr) 70px 110px 90px 110px' }}>
                    <div className="av-card-cell">
                      <div className="av-thumb">
                        <CardImage cardImageLink={record.card_image_link} alt={record.card_name} fill className="object-contain" sizes="48px" />
                      </div>
                      <div className="av-card-meta">
                        <div className="av-card-name">{record.card_name}</div>
                        <div className="av-card-issuer">{record.bank}</div>
                      </div>
                    </div>
                    <span>{record.credit_score}</span>
                    <span>${record.listed_income?.toLocaleString()}</span>
                    <span style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
                      <span className={'av-pill ' + (record.result ? 'av-pill-app' : 'av-pill-den')}>
                        {record.result ? 'Approved' : 'Denied'}
                      </span>
                      <ReviewPill review={record.admin_review} />
                    </span>
                    <span className="av-mono">{new Date(record.submit_datetime).toLocaleDateString()}</span>
                  </div>
                ))}
              </div>
            </div>
          </section>

          <section className="av-section">
            <div className="av-section-head">
              <h3 className="av-section-h" style={{ fontSize: 14 }}>Approval searches</h3>
              <span className="av-section-meta">{userData.searches.length} entries</span>
            </div>
            <div className="av-tape">
              <div className="av-tape-scroll">
                <div className="av-tape-head" style={{ gridTemplateColumns: '110px 110px 130px 1fr' }}>
                  <span>Credit Score</span>
                  <span>Income</span>
                  <span>Credit Length</span>
                  <span>Date</span>
                </div>
                {userData.searches.length === 0 ? (
                  <div className="av-tape-empty">No searches.</div>
                ) : userData.searches.map((search) => (
                  <div key={search.id} className="av-tape-row" style={{ gridTemplateColumns: '110px 110px 130px 1fr' }}>
                    <span>{search.credit_score}</span>
                    <span>${search.income?.toLocaleString()}</span>
                    <span>{search.length_credit} years</span>
                    <span className="av-mono">{new Date(search.created_at).toLocaleString()}</span>
                  </div>
                ))}
              </div>
            </div>
          </section>

          <section className="av-section">
            <div className="av-section-head">
              <h3 className="av-section-h" style={{ fontSize: 14 }}>Referrals</h3>
              <span className="av-section-meta">{userData.referrals.length} entries</span>
            </div>
            <div className="av-tape">
              <div className="av-tape-scroll">
                <div className="av-tape-head" style={{ gridTemplateColumns: 'minmax(180px, 1.2fr) minmax(200px, 1.4fr) 110px 110px 110px' }}>
                  <span>Card</span>
                  <span>Link</span>
                  <span>Status</span>
                  <span>Stats</span>
                  <span>Date</span>
                </div>
                {userData.referrals.length === 0 ? (
                  <div className="av-tape-empty">No referrals.</div>
                ) : userData.referrals.map((referral) => (
                  <div key={referral.referral_id} className="av-tape-row" style={{ gridTemplateColumns: 'minmax(180px, 1.2fr) minmax(200px, 1.4fr) 110px 110px 110px' }}>
                    <div className="av-card-cell">
                      <div className="av-thumb">
                        <CardImage cardImageLink={referral.card_image_link} alt={referral.card_name} fill className="object-contain" sizes="48px" />
                      </div>
                      <div className="av-card-meta">
                        <div className="av-card-name">{referral.card_name}</div>
                        <div className="av-card-issuer">{referral.bank}</div>
                      </div>
                    </div>
                    <a
                      href={referral.referral_link}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="av-link"
                      style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 }}
                    >
                      {referral.referral_link}
                    </a>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {isRejectedReferral(referral) ? (
                        <span className="av-pill av-pill-den">Rejected</span>
                      ) : (
                        <>
                          <span className={'av-pill ' + (referral.admin_approved ? 'av-pill-app' : 'av-pill-pen')}>
                            {referral.admin_approved ? 'Approved' : 'Pending'}
                          </span>
                          {referral.archived_at && <span className="av-pill av-pill-arch">Archived</span>}
                        </>
                      )}
                    </div>
                    <div className="av-mono" style={{ color: 'var(--ink-2)' }}>
                      <div>{referral.impressions} views</div>
                      <div>{referral.clicks} clicks{typeof referral.unique_clicks === 'number' ? ` (${referral.unique_clicks} uniq)` : ''}</div>
                    </div>
                    <span className="av-mono">{new Date(referral.submit_datetime).toLocaleDateString()}</span>
                  </div>
                ))}
              </div>
            </div>
          </section>
        </>
      )}
    </>
  );
}

// ============ CARD DATA TAB ============
const CREDIT_SCORE_SOURCES = ['FICO: *', 'FICO: Experian', 'FICO: TransUnion', 'FICO: Equifax', 'VantageScore'];

function CardDataTab({
  getToken,
  onUserClick
}: {
  getToken: () => Promise<string | null>;
  onUserClick: (userId: string) => void;
}) {
  const { cards } = useCardCatalog();
  const [cardSearch, setCardSearch] = useState('');
  const [selectedCard, setSelectedCard] = useState<Card | null>(null);
  const [showDropdown, setShowDropdown] = useState(false);
  const [cardRecords, setCardRecords] = useState<AdminRecordDetail[]>([]);
  const [cardRecordsTotal, setCardRecordsTotal] = useState(0);
  const [loadingRecords, setLoadingRecords] = useState(false);
  const [processingId, setProcessingId] = useState<number | null>(null);
  const [editingRecord, setEditingRecord] = useState<AdminRecordDetail | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [tableError, setTableError] = useState<string | null>(null);

  const filteredCards = filterCardCatalog(cards, cardSearch);

  const openEditor = (record: AdminRecordDetail) => {
    setEditError(null);
    setEditingRecord(record);
  };

  const closeEditor = () => {
    setEditError(null);
    setEditingRecord(null);
  };

  const loadCardRecords = async (card: Card) => {
    setLoadingRecords(true);
    try {
      const token = await getToken();
      if (!token) return;
      const dbCardId = card.db_card_id || card.card_id;
      const data = await getAdminRecords(token, 500, 0, typeof dbCardId === 'number' ? dbCardId : parseInt(String(dbCardId)));
      setCardRecords(data.records as AdminRecordDetail[]);
      setCardRecordsTotal(data.total);
    } catch (err) {
      console.error("Error loading card records:", err);
    } finally {
      setLoadingRecords(false);
    }
  };

  const handleSelectCard = (card: Card) => {
    setSelectedCard(card);
    setCardSearch(card.card_name);
    setShowDropdown(false);
    setEditingRecord(null);
    loadCardRecords(card);
  };

  const handleDeleteRecord = async (recordId: number) => {
    if (!confirm("Are you sure you want to delete this data point?")) return;
    setProcessingId(recordId);
    setTableError(null);
    try {
      const token = await getToken();
      if (!token) return;
      await deleteAdminRecord(recordId, token);
      setCardRecords(prev => prev.filter(r => r.record_id !== recordId));
      setCardRecordsTotal(prev => prev - 1);
    } catch (err) {
      setTableError(err instanceof Error ? err.message : "Failed to delete record");
    } finally {
      setProcessingId(null);
    }
  };

  // Reject (2) or undo a reject back to held (0), in place.
  const handleSetReview = async (record: AdminRecordDetail, nextReview: 0 | 2) => {
    setProcessingId(record.record_id);
    setTableError(null);
    try {
      const token = await getToken();
      if (!token) return;
      await updateAdminRecord({ record_id: record.record_id, admin_review: nextReview }, token);
      setCardRecords(prev => prev.map(r => (r.record_id === record.record_id ? { ...r, admin_review: nextReview } : r)));
    } catch (err) {
      setTableError(err instanceof Error ? err.message : "Failed to update record");
    } finally {
      setProcessingId(null);
    }
  };

  const handleUpdateRecord = async (data: { record_id: number; [key: string]: unknown }) => {
    setProcessingId(data.record_id);
    setEditError(null);
    try {
      const token = await getToken();
      if (!token) return;
      await updateAdminRecord(data, token);
      // Reload records to get fresh data
      if (selectedCard) await loadCardRecords(selectedCard);
      setEditingRecord(null);
    } catch (err) {
      // Inline, not alert(): a native dialog blocks the whole page until it is
      // dismissed, which turns a one-line validation failure into what looks
      // like a frozen browser (and wedges automated tooling outright). The
      // modal also has to stay open so the entered values survive the error.
      setEditError(err instanceof Error ? err.message : "Failed to update record");
    } finally {
      setProcessingId(null);
    }
  };

  return (
    <>
      <section className="av-section">
        <div className="av-section-head">
          <div>
            <h2 className="av-section-h">
              <CreditCardIcon className="av-section-h-icon" />
              Card data
            </h2>
            <p className="av-section-sub">Inspect and edit individual data points by card.</p>
          </div>
        </div>
        <div className="av-cardselect">
          {selectedCard ? (
            <div className="av-cardselect-chip">
              <div className="av-thumb av-thumb-sm">
                <CardImage cardImageLink={selectedCard.card_image_link} alt={selectedCard.card_name} fill className="object-contain" sizes="40px" />
              </div>
              <div className="av-card-meta" style={{ flex: 1 }}>
                <div className="av-card-name">{selectedCard.card_name}</div>
                <div className="av-card-issuer">{selectedCard.bank}</div>
              </div>
              <button
                type="button"
                onClick={() => { setSelectedCard(null); setCardSearch(''); setCardRecords([]); setCardRecordsTotal(0); }}
                className="av-row-action-btn"
                title="Clear"
              >
                <XMarkIcon />
              </button>
            </div>
          ) : (
            <>
              <input
                type="text"
                value={cardSearch}
                onChange={(e) => { setCardSearch(e.target.value); setShowDropdown(true); }}
                onFocus={() => setShowDropdown(true)}
                placeholder="Search cards…"
                className="av-input"
              />
              {showDropdown && filteredCards.length > 0 && (
                <ul className="av-cardselect-dd">
                  {filteredCards.slice(0, 50).map((card) => (
                    <li key={card.card_id} onClick={() => handleSelectCard(card)}>
                      <div className="av-thumb av-thumb-sm">
                        <CardImage cardImageLink={card.card_image_link} alt={card.card_name} fill className="object-contain" sizes="32px" />
                      </div>
                      <span>{card.card_name}</span>
                      <span className="av-card-issuer">({card.bank})</span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </section>

      {selectedCard && (
        <section className="av-section">
          <div className="av-section-head">
            <h3 className="av-section-h" style={{ fontSize: 14 }}>Data points</h3>
            <span className="av-section-meta">{cardRecordsTotal.toLocaleString()} for {selectedCard.card_name}</span>
          </div>

          {tableError && (
            <div className="av-banner av-banner-err" style={{ marginTop: 0, marginBottom: 14 }} role="alert">
              {tableError}
            </div>
          )}

          {loadingRecords ? (
            <div className="av-tape av-tape-empty">Loading data points…</div>
          ) : cardRecords.length === 0 ? (
            <div className="av-tape av-tape-empty">No data points for this card.</div>
          ) : (
            <div className="av-tape">
              <div className="av-tape-scroll">
                <div className="av-tape-head" style={{ gridTemplateColumns: '60px 70px 130px 90px 80px 90px 90px 80px 90px 90px minmax(120px, 1fr) 100px' }}>
                  <span>ID</span>
                  <span>Score</span>
                  <span>Source</span>
                  <span>Income</span>
                  <span>Credit Age</span>
                  <span>Result</span>
                  <span>Limit</span>
                  <span>Bank cust.</span>
                  <span>Inquiries</span>
                  <span>Applied</span>
                  <span>Submitter</span>
                  <span />
                </div>
                {cardRecords.map((record) => (
                  <div key={record.record_id} className="av-tape-row" style={{ gridTemplateColumns: '60px 70px 130px 90px 80px 90px 90px 80px 90px 90px minmax(120px, 1fr) 100px' }}>
                    <span className="av-mono">{record.record_id}</span>
                    <span>{record.credit_score}</span>
                    <span className="av-mono">{record.credit_score_source !== undefined ? CREDIT_SCORE_SOURCES[record.credit_score_source] || '-' : '-'}</span>
                    <span>${record.listed_income?.toLocaleString()}</span>
                    <span>{record.length_credit != null ? `${record.length_credit}y` : '-'}</span>
                    <span style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
                      <span className={'av-pill ' + (record.result ? 'av-pill-app' : 'av-pill-den')}>
                        {record.result ? 'Approved' : 'Denied'}
                      </span>
                      <ReviewPill review={record.admin_review} />
                    </span>
                    <span>{record.starting_credit_limit != null ? `$${record.starting_credit_limit.toLocaleString()}` : '-'}</span>
                    <span>{record.bank_customer !== undefined ? (record.bank_customer ? 'Yes' : 'No') : '-'}</span>
                    <span className="av-mono">
                      {record.inquiries_3 != null || record.inquiries_12 != null || record.inquiries_24 != null
                        ? `${record.inquiries_3 ?? '-'}/${record.inquiries_12 ?? '-'}/${record.inquiries_24 ?? '-'}`
                        : '-'}
                    </span>
                    <span className="av-mono">
                      {record.date_applied ? new Date(record.date_applied).toLocaleDateString('en-US', { year: 'numeric', month: 'short' }) : '-'}
                    </span>
                    <SubmitterLink submitterId={record.submitter_id} onUserClick={onUserClick} fallback="-" />
                    <div className="av-row-actions">
                      <button
                        type="button"
                        onClick={() => openEditor(record)}
                        className="av-row-action-btn av-action-edit"
                        title="Edit"
                      >
                        <PencilIcon />
                      </button>
                      {record.admin_review === REVIEW_REJECTED ? (
                        <button
                          type="button"
                          onClick={() => handleSetReview(record, 0)}
                          disabled={processingId === record.record_id}
                          className="av-row-action-btn"
                          title="Undo reject (back to held)"
                          aria-label="Undo reject"
                        >
                          <ArrowUturnLeftIcon />
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleSetReview(record, 2)}
                          disabled={processingId === record.record_id}
                          className="av-row-action-btn av-action-danger"
                          title="Reject (keep it, never publish it)"
                          aria-label="Reject record"
                        >
                          <NoSymbolIcon />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => handleDeleteRecord(record.record_id)}
                        disabled={processingId === record.record_id}
                        className="av-row-action-btn av-action-danger"
                        title="Delete"
                      >
                        <TrashIcon />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {editingRecord && (
        <EditRecordModal
          record={editingRecord}
          processing={processingId === editingRecord.record_id}
          error={editError}
          onSave={handleUpdateRecord}
          onClose={closeEditor}
        />
      )}
    </>
  );
}

function EditRecordModal({
  record,
  processing,
  error,
  onSave,
  onClose
}: {
  record: AdminRecordDetail;
  processing: boolean;
  error?: string | null;
  onSave: (data: { record_id: number; [key: string]: unknown }) => void;
  onClose: () => void;
}) {
  const [creditScore, setCreditScore] = useState(record.credit_score);
  const [creditScoreSource, setCreditScoreSource] = useState(record.credit_score_source ?? 0);
  const [income, setIncome] = useState(record.listed_income);
  const [lengthCredit, setLengthCredit] = useState<number | null>(record.length_credit ?? null);
  const [totalOpenCards, setTotalOpenCards] = useState<number | null>(record.total_open_cards ?? null);
  const [result, setResult] = useState(!!record.result);
  const [startingCreditLimit, setStartingCreditLimit] = useState<number | null>(record.starting_credit_limit ?? null);
  const [reasonDeniedCode, setReasonDeniedCode] = useState(record.reason_denied_code ?? '');
  const [bankCustomer, setBankCustomer] = useState(!!record.bank_customer);
  const [inquiries3, setInquiries3] = useState<number | null>(record.inquiries_3 ?? null);
  const [inquiries12, setInquiries12] = useState<number | null>(record.inquiries_12 ?? null);
  const [inquiries24, setInquiries24] = useState<number | null>(record.inquiries_24 ?? null);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSave({
      record_id: record.record_id,
      credit_score: creditScore,
      credit_score_source: creditScoreSource,
      listed_income: income,
      length_credit: lengthCredit,
      total_open_cards: totalOpenCards,
      result,
      starting_credit_limit: result ? startingCreditLimit : null,
      reason_denied_code: result ? null : (reasonDeniedCode || null),
      bank_customer: bankCustomer,
      inquiries_3: inquiries3,
      inquiries_12: inquiries12,
      inquiries_24: inquiries24,
    });
  };

  return (
    <div className="landing-v2 admin-v2">
      <div className="av-modal-overlay" onClick={onClose}>
        <div className="av-modal" onClick={(e) => e.stopPropagation()}>
          <div className="av-modal-head">
            <h3 className="av-modal-h">Edit record #{record.record_id}</h3>
            <button type="button" onClick={onClose} className="av-modal-close" title="Close">
              <XMarkIcon style={{ width: 18, height: 18 }} />
            </button>
          </div>
          <form onSubmit={handleSubmit}>
            <div className="av-modal-body">
              {error && (
                <div className="av-banner av-banner-err" style={{ marginTop: 0, marginBottom: 14 }} role="alert">
                  {error}
                </div>
              )}
              <div className="av-field">
                <label className="av-field-label">Credit Score</label>
                <div className="av-inputgroup">
                  <input
                    type="number"
                    value={creditScore}
                    onChange={(e) => setCreditScore(parseInt(e.target.value) || 300)}
                    min={300}
                    max={850}
                    className="av-input"
                  />
                  <select
                    value={creditScoreSource}
                    onChange={(e) => setCreditScoreSource(parseInt(e.target.value))}
                    className="av-select"
                  >
                    {CREDIT_SCORE_SOURCES.map((src, i) => (
                      <option key={i} value={i}>{src}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="av-field">
                <label className="av-field-label">Annual Income</label>
                <NumericFormat
                  value={income}
                  onValueChange={(values) => setIncome(values.floatValue || 0)}
                  thousandSeparator
                  prefix="$"
                  className="av-input"
                />
              </div>

              <div className="av-grid-2">
                <div className="av-field">
                  <label className="av-field-label">Age of Oldest Account (years)</label>
                  <input
                    type="number"
                    value={lengthCredit ?? ''}
                    onChange={(e) => setLengthCredit(e.target.value === '' ? null : parseInt(e.target.value))}
                    min={0}
                    max={100}
                    placeholder="Optional"
                    className="av-input"
                  />
                </div>
                <div className="av-field">
                  <label className="av-field-label">Total Open Cards</label>
                  <input
                    type="number"
                    value={totalOpenCards ?? ''}
                    onChange={(e) => setTotalOpenCards(e.target.value === '' ? null : parseInt(e.target.value))}
                    min={0}
                    max={500}
                    placeholder="Optional"
                    className="av-input"
                  />
                </div>
              </div>

              <div className="av-field" style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                <label className="av-field-label" style={{ margin: 0 }}>Existing bank customer?</label>
                <button
                  type="button"
                  onClick={() => setBankCustomer(!bankCustomer)}
                  className={'av-switch' + (bankCustomer ? ' on' : '')}
                  aria-pressed={bankCustomer}
                >
                  <span className="av-switch-thumb" />
                </button>
              </div>

              <div className="av-field">
                <label className="av-field-label">Hard Inquiries</label>
                <div className="av-grid-3">
                  <div className="av-field">
                    <span className="av-field-sub">Last 3 mo</span>
                    <input
                      type="number"
                      value={inquiries3 ?? ''}
                      onChange={(e) => setInquiries3(e.target.value === '' ? null : parseInt(e.target.value))}
                      min={0} max={50} placeholder="-"
                      className="av-input"
                    />
                  </div>
                  <div className="av-field">
                    <span className="av-field-sub">Last 12 mo</span>
                    <input
                      type="number"
                      value={inquiries12 ?? ''}
                      onChange={(e) => setInquiries12(e.target.value === '' ? null : parseInt(e.target.value))}
                      min={0} max={50} placeholder="-"
                      className="av-input"
                    />
                  </div>
                  <div className="av-field">
                    <span className="av-field-sub">Last 24 mo</span>
                    <input
                      type="number"
                      value={inquiries24 ?? ''}
                      onChange={(e) => setInquiries24(e.target.value === '' ? null : parseInt(e.target.value))}
                      min={0} max={50} placeholder="-"
                      className="av-input"
                    />
                  </div>
                </div>
              </div>

              <div className="av-field">
                <label className="av-field-label">Result</label>
                <div className="av-result-toggle">
                  <button
                    type="button"
                    onClick={() => setResult(true)}
                    className={'av-result-btn av-result-approved' + (result ? ' active' : '')}
                  >
                    Approved
                  </button>
                  <button
                    type="button"
                    onClick={() => setResult(false)}
                    className={'av-result-btn av-result-denied' + (!result ? ' active' : '')}
                  >
                    Denied
                  </button>
                </div>
              </div>

              {result && (
                <div className="av-field">
                  <label className="av-field-label">Starting Credit Limit</label>
                  <NumericFormat
                    value={startingCreditLimit ?? ''}
                    onValueChange={(values) => setStartingCreditLimit(values.floatValue ?? null)}
                    thousandSeparator
                    prefix="$"
                    placeholder="Optional"
                    className="av-input"
                  />
                </div>
              )}

              {!result && (
                <div className="av-field">
                  <label className="av-field-label">Reason for Denial</label>
                  <select
                    value={reasonDeniedCode}
                    onChange={(e) => setReasonDeniedCode(e.target.value)}
                    className="av-select"
                  >
                    <option value="">Select a reason…</option>
                    {REASON_DENIED_OPTIONS.map((opt) => (
                      <option key={opt.code} value={opt.code}>{opt.label}</option>
                    ))}
                  </select>
                </div>
              )}
            </div>
            <div className="av-modal-foot">
              <button type="submit" disabled={processing} className="av-btn av-btn-primary">
                {processing ? 'Saving…' : 'Save Changes'}
              </button>
              <button type="button" onClick={onClose} className="av-btn av-btn-outline">
                Cancel
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}

// ============ SUBMIT RECORD TAB ============

// Keep in sync with REASON_DENIED_OPTIONS in
// apps/web-next/src/components/forms/SubmitRecordModal.tsx and

function SubmitRecordTab({ getToken, onSuccess }: { getToken: () => Promise<string | null>; onSuccess: () => void }) {
  const { cards, error: cardCatalogError } = useCardCatalog({ activeOnly: true });
  const [cardSearch, setCardSearch] = useState('');
  const [selectedCard, setSelectedCard] = useState<Card | null>(null);
  const [showDropdown, setShowDropdown] = useState(false);
  const [submitterName, setSubmitterName] = useState('');
  const [creditScore, setCreditScore] = useState(700);
  const [creditScoreSource, setCreditScoreSource] = useState(0);
  const [income, setIncome] = useState(50000);
  const [dateApplied, setDateApplied] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  });
  const [lengthCredit, setLengthCredit] = useState<number | null>(null);
  const [totalOpenCards, setTotalOpenCards] = useState<number | null>(null);
  const [bankCustomer, setBankCustomer] = useState(false);
  const [inquiries3, setInquiries3] = useState<number | null>(null);
  const [inquiries12, setInquiries12] = useState<number | null>(null);
  const [inquiries24, setInquiries24] = useState<number | null>(null);
  const [result, setResult] = useState(true);
  const [startingCreditLimit, setStartingCreditLimit] = useState<number | null>(null);
  const [reasonDeniedCode, setReasonDeniedCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [successMessage, setSuccessMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');

  useEffect(() => {
    if (cardCatalogError) {
      setErrorMessage(cardCatalogError);
    }
  }, [cardCatalogError]);

  const filteredCards = filterCardCatalog(cards, cardSearch);

  const resetForm = () => {
    setSelectedCard(null);
    setCardSearch('');
    setSubmitterName('');
    setCreditScore(700);
    setCreditScoreSource(0);
    setIncome(50000);
    const now = new Date();
    setDateApplied(`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`);
    setLengthCredit(null);
    setTotalOpenCards(null);
    setBankCustomer(false);
    setInquiries3(null);
    setInquiries12(null);
    setInquiries24(null);
    setResult(true);
    setStartingCreditLimit(null);
    setReasonDeniedCode('');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCard) {
      setErrorMessage('Please select a card');
      return;
    }
    if (!submitterName.trim()) {
      setErrorMessage('Please enter a submitter name');
      return;
    }

    setSubmitting(true);
    setErrorMessage('');
    setSuccessMessage('');

    try {
      const token = await getToken();
      if (!token) {
        setErrorMessage('No auth token');
        return;
      }

      const [year, month] = dateApplied.split('-');
      const dateAppliedValue = new Date(parseInt(year), parseInt(month) - 1, 15);

      await createAdminRecord({
        card_id: selectedCard.db_card_id || selectedCard.card_id,
        credit_score: creditScore,
        credit_score_source: creditScoreSource,
        result,
        listed_income: income,
        length_credit: lengthCredit ?? undefined,
        total_open_cards: totalOpenCards ?? undefined,
        starting_credit_limit: result && startingCreditLimit != null ? startingCreditLimit : undefined,
        reason_denied_code: !result && reasonDeniedCode ? reasonDeniedCode : undefined,
        date_applied: dateAppliedValue,
        bank_customer: bankCustomer,
        inquiries_3: inquiries3 ?? undefined,
        inquiries_12: inquiries12 ?? undefined,
        inquiries_24: inquiries24 ?? undefined,
        submitter_name: submitterName.trim(),
      }, token);

      setSuccessMessage(`Record submitted for ${selectedCard.card_name}`);
      resetForm();
      onSuccess();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to submit record');
    } finally {
      setSubmitting(false);
    }
  };

  const creditScoreSources = ['FICO: *', 'FICO: Experian', 'FICO: TransUnion', 'FICO: Equifax', 'VantageScore'];

  return (
    <div className="av-panel" style={{ maxWidth: 720, padding: 0 }}>
      <div className="av-panel-head">
        <h3 className="av-panel-h">Submit record on behalf of user</h3>
        <span className="av-panel-meta">manual entry — bypasses signup</span>
      </div>
      <div style={{ padding: '18px' }}>
        {successMessage && (
          <div className="av-banner av-banner-ok" style={{ marginTop: 0, marginBottom: 14 }}>
            {successMessage}
          </div>
        )}
        {errorMessage && (
          <div className="av-banner av-banner-err" style={{ marginTop: 0, marginBottom: 14 }}>
            {errorMessage}
          </div>
        )}

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="av-field">
            <label className="av-field-label">Card</label>
            <div className="av-cardselect" style={{ maxWidth: 'none' }}>
              {selectedCard ? (
                <div className="av-cardselect-chip">
                  <div className="av-thumb av-thumb-sm">
                    <CardImage cardImageLink={selectedCard.card_image_link} alt={selectedCard.card_name} fill className="object-contain" sizes="40px" />
                  </div>
                  <div className="av-card-meta" style={{ flex: 1 }}>
                    <div className="av-card-name">{selectedCard.card_name}</div>
                    <div className="av-card-issuer">{selectedCard.bank}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => { setSelectedCard(null); setCardSearch(''); }}
                    className="av-row-action-btn"
                    title="Clear"
                  >
                    <XMarkIcon />
                  </button>
                </div>
              ) : (
                <>
                  <input
                    type="text"
                    value={cardSearch}
                    onChange={(e) => { setCardSearch(e.target.value); setShowDropdown(true); }}
                    onFocus={() => setShowDropdown(true)}
                    placeholder="Search cards…"
                    className="av-input"
                  />
                  {showDropdown && filteredCards.length > 0 && (
                    <ul className="av-cardselect-dd">
                      {filteredCards.slice(0, 50).map((card) => (
                        <li
                          key={card.card_id}
                          onClick={() => {
                            setSelectedCard(card);
                            setCardSearch(card.card_name);
                            setShowDropdown(false);
                          }}
                        >
                          <div className="av-thumb av-thumb-sm">
                            <CardImage cardImageLink={card.card_image_link} alt={card.card_name} fill className="object-contain" sizes="32px" />
                          </div>
                          <span>{card.card_name}</span>
                          <span className="av-card-issuer">({card.bank})</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
            </div>
          </div>

          <div className="av-field">
            <label className="av-field-label">Submitter name</label>
            <input
              type="text"
              value={submitterName}
              onChange={(e) => setSubmitterName(e.target.value)}
              placeholder="e.g. Reddit user, email, forum handle…"
              className="av-input"
              required
            />
          </div>

          <div className="av-field">
            <label className="av-field-label">Credit score</label>
            <div className="av-inputgroup">
              <input
                type="number"
                value={creditScore}
                onChange={(e) => setCreditScore(parseInt(e.target.value) || 300)}
                min={300}
                max={850}
                className="av-input"
                required
              />
              <select
                value={creditScoreSource}
                onChange={(e) => setCreditScoreSource(parseInt(e.target.value))}
                className="av-select"
              >
                {creditScoreSources.map((src, i) => (
                  <option key={i} value={i}>{src}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="av-grid-2">
            <div className="av-field">
              <label className="av-field-label">Annual income</label>
              <NumericFormat
                value={income}
                onValueChange={(values) => setIncome(values.floatValue || 0)}
                thousandSeparator
                prefix="$"
                className="av-input"
              />
            </div>
            <div className="av-field">
              <label className="av-field-label">Application date</label>
              <input
                type="month"
                value={dateApplied}
                onChange={(e) => setDateApplied(e.target.value)}
                min="2019-01"
                className="av-input"
                required
              />
            </div>
          </div>

          <div className="av-grid-2">
            <div className="av-field">
              <label className="av-field-label">Age of oldest account (years)</label>
              <input
                type="number"
                value={lengthCredit ?? ''}
                onChange={(e) => setLengthCredit(e.target.value === '' ? null : parseInt(e.target.value))}
                min={0}
                max={100}
                placeholder="Optional"
                className="av-input"
              />
            </div>
            <div className="av-field">
              <label className="av-field-label">Total open cards</label>
              <input
                type="number"
                value={totalOpenCards ?? ''}
                onChange={(e) => setTotalOpenCards(e.target.value === '' ? null : parseInt(e.target.value))}
                min={0}
                max={500}
                placeholder="Optional"
                className="av-input"
              />
            </div>
          </div>

          <div className="av-field" style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <label className="av-field-label" style={{ margin: 0 }}>Existing bank customer?</label>
            <button
              type="button"
              onClick={() => setBankCustomer(!bankCustomer)}
              className={'av-switch' + (bankCustomer ? ' on' : '')}
              aria-pressed={bankCustomer}
            >
              <span className="av-switch-thumb" />
            </button>
          </div>

          <div className="av-field">
            <label className="av-field-label">Hard inquiries</label>
            <div className="av-grid-3">
              <div className="av-field">
                <span className="av-field-sub">Last 3 months</span>
                <input
                  type="number"
                  value={inquiries3 ?? ''}
                  onChange={(e) => setInquiries3(e.target.value === '' ? null : parseInt(e.target.value))}
                  min={0} max={50} placeholder="-"
                  className="av-input"
                />
              </div>
              <div className="av-field">
                <span className="av-field-sub">Last 12 months</span>
                <input
                  type="number"
                  value={inquiries12 ?? ''}
                  onChange={(e) => setInquiries12(e.target.value === '' ? null : parseInt(e.target.value))}
                  min={0} max={50} placeholder="-"
                  className="av-input"
                />
              </div>
              <div className="av-field">
                <span className="av-field-sub">Last 24 months</span>
                <input
                  type="number"
                  value={inquiries24 ?? ''}
                  onChange={(e) => setInquiries24(e.target.value === '' ? null : parseInt(e.target.value))}
                  min={0} max={50} placeholder="-"
                  className="av-input"
                />
              </div>
            </div>
          </div>

          <div className="av-field">
            <label className="av-field-label">Result</label>
            <div className="av-result-toggle">
              <button
                type="button"
                onClick={() => setResult(true)}
                className={'av-result-btn av-result-approved' + (result ? ' active' : '')}
              >
                Approved
              </button>
              <button
                type="button"
                onClick={() => setResult(false)}
                className={'av-result-btn av-result-denied' + (!result ? ' active' : '')}
              >
                Denied
              </button>
            </div>
          </div>

          {result && (
            <div className="av-field">
              <label className="av-field-label">Starting credit limit</label>
              <NumericFormat
                value={startingCreditLimit ?? ''}
                onValueChange={(values) => setStartingCreditLimit(values.floatValue ?? null)}
                thousandSeparator
                prefix="$"
                placeholder="Optional"
                className="av-input"
              />
            </div>
          )}

          {!result && (
            <div className="av-field">
              <label className="av-field-label">Reason for denial</label>
              <select
                value={reasonDeniedCode}
                onChange={(e) => setReasonDeniedCode(e.target.value)}
                className="av-select"
              >
                <option value="">Select a reason…</option>
                {REASON_DENIED_OPTIONS.map((opt) => (
                  <option key={opt.code} value={opt.code}>{opt.label}</option>
                ))}
              </select>
            </div>
          )}

          <button
            type="submit"
            disabled={submitting || !selectedCard}
            className="av-btn av-btn-primary"
            style={{ alignSelf: 'flex-start', padding: '9px 20px' }}
          >
            {submitting ? 'Submitting…' : 'Submit record'}
          </button>
        </form>
      </div>
    </div>
  );
}

// ============ AUDIT TAB ============
function AuditTab({ logs }: { logs: AuditLogEntry[] }) {
  const pillForAction = (a: string) =>
    a === 'DELETE' ? 'av-pill-den'
    : a === 'APPROVE' ? 'av-pill-app'
    : a === 'ADMIN_CREATE' ? 'av-pill-info'
    : 'av-pill';

  return (
    <div className="av-tape">
      <div className="av-tape-scroll">
        <div className="av-tape-head" style={{ gridTemplateColumns: '100px 140px minmax(140px, 1fr) 160px minmax(140px, 1.4fr)' }}>
          <span>Action</span>
          <span>Entity</span>
          <span>Admin</span>
          <span>Date</span>
          <span>Details</span>
        </div>
        {logs.length === 0 ? (
          <div className="av-tape-empty">No audit log entries yet.</div>
        ) : logs.map((log) => (
          <div key={log.id} className="av-tape-row" style={{ gridTemplateColumns: '100px 140px minmax(140px, 1fr) 160px minmax(140px, 1.4fr)' }}>
            <span>
              <span className={'av-pill ' + pillForAction(log.action)}>{log.action}</span>
            </span>
            <span>{log.entity_type} #{log.entity_id}</span>
            <span className="av-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{log.admin_email || log.admin_id}</span>
            <span className="av-mono">{new Date(log.created_at).toLocaleString()}</span>
            <span className="av-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {log.details ? JSON.stringify(JSON.parse(log.details), null, 0).slice(0, 80) + '…' : '-'}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
