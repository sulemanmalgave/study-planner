import React, { useCallback, useEffect, useState } from 'react';
import {
  Search,
  RefreshCw,
  ShieldCheck,
  Download,
  AlertCircle,
  Check,
  Loader2,
  ArrowRight,
  Clock,
  FileText,
} from 'lucide-react';
import { getAuthHeaders } from '../lib/emailAuth';

type AdminSubTab = 'inspector' | 'queue' | 'health' | 'audit';
type TicketStatusFilter = 'all' | 'open' | 'in_review' | 'resolved' | 'declined';

interface InspectResponse {
  ok: boolean;
  findings: string[];
  providerChecked: string;
  providerStatus: string;
  providerVerified: boolean;
  providerUnavailable: boolean;
  providerRecord: Record<string, any> | null;
  internalRecord: Record<string, any> | null;
  internalTransactionLocks: Array<Record<string, any>>;
  linkedUser: { userId: string; email: string | null; username: string | null } | null;
  recommendedAction: string;
  auditId: string;
}

interface SupportTicket {
  ticketId: string;
  referenceCode: string;
  userId: string;
  userEmail: string | null;
  provider: string;
  transactionId: string;
  note: string;
  restoreErrorCode?: string | null;
  status: 'open' | 'in_review' | 'resolved' | 'declined';
  resolutionNote?: string | null;
  resolvedBy?: string | null;
  createdAt: string;
  updatedAt: string;
}

interface HealthResponse {
  ok: boolean;
  persistentStoreConfigured: boolean;
  databaseId: string;
  projectId: string;
  subscriptions: {
    total: number;
    active: number;
    cancelledButStillPaid: number;
    expired: number;
    refundedOrReversed: number;
  };
  webhooks: {
    totalEvents: number;
    last24hCount: number;
    last24hSignatureFailures: number;
    lastPaypalEventAt: string | null;
    lastRazorpayEventAt: string | null;
    recentEvents: Array<{
      eventKey: string;
      provider: 'paypal' | 'razorpay';
      eventType: string;
      resourceId: string | null;
      status: string;
      signatureValid: boolean;
      processedAt: string;
      outcome: string | null;
    }>;
  };
  supportQueue: {
    openCount: number;
    inReviewCount: number;
    resolvedCount: number;
    totalCount: number;
  };
  reconciliation: {
    lastRunAt: string | null;
    recentRuns: Array<{
      runId: string;
      trigger: string;
      actorEmail: string;
      startedAt: string;
      completedAt: string;
      checkedCount: number;
      updatedCount: number;
      preservedOnOutageCount: number;
      mismatchesFound: number;
      providerErrorsCount: number;
    }>;
  };
}

interface AuditLogEntry {
  auditId: string;
  actorUserId: string;
  actorEmail: string;
  action: string;
  provider: string;
  transactionId?: string | null;
  targetUserId?: string | null;
  reason: string;
  outcome: string;
  createdAt: string;
}

function formatDateTime(iso?: string | null): string {
  if (!iso) return 'None recorded';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatFindingLabel(code: string): string {
  const labels: Record<string, string> = {
    matched_active: 'Matched Active',
    cancelled_but_still_paid: 'Cancelled — Paid Through',
    missing_internal_record: 'Missing Internal Record',
    duplicate_records: 'Duplicate Records',
    account_linkage_mismatch: 'Account Linkage Mismatch',
    status_mismatch: 'Status Mismatch',
    expired: 'Expired',
    refunded: 'Refunded',
    reversed: 'Reversed / Chargeback',
    pending: 'Pending Settlement',
    suspended: 'Suspended',
    provider_unavailable: 'Provider Temporarily Unavailable',
    provider_not_configured: 'Provider Credentials Not Configured',
    not_found: 'Not Found at Provider',
  };
  return labels[code] || code.replace(/_/g, ' ');
}

function findingToneClass(code: string): string {
  if (code === 'matched_active') return 'text-emerald-700 font-semibold';
  if (code === 'cancelled_but_still_paid' || code === 'missing_internal_record' || code === 'status_mismatch' || code === 'provider_unavailable' || code === 'provider_not_configured') {
    return 'text-amber-700 font-semibold';
  }
  return 'text-red-700 font-semibold';
}

export default function AdminOperationsView() {
  const [subTab, setSubTab] = useState<AdminSubTab>('inspector');

  // Shared health / batch reconciliation state
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [loadingHealth, setLoadingHealth] = useState(false);
  const [runningBatch, setRunningBatch] = useState(false);
  const [globalNotice, setGlobalNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Inspector & Repair state
  const [searchTxId, setSearchTxId] = useState('');
  const [searchCustomerId, setSearchCustomerId] = useState('');
  const [searchProvider, setSearchProvider] = useState<'auto' | 'paypal' | 'razorpay'>('auto');
  const [inspecting, setInspecting] = useState(false);
  const [inspectResult, setInspectResult] = useState<InspectResponse | null>(null);
  const [inspectError, setInspectError] = useState<string | null>(null);

  const [repairTargetUserId, setRepairTargetUserId] = useState('');
  const [repairProvider, setRepairProvider] = useState<'paypal' | 'razorpay'>('paypal');
  const [repairReason, setRepairReason] = useState('');
  const [repairing, setRepairing] = useState(false);
  const [repairFeedback, setRepairFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Support Queue state
  const [tickets, setTickets] = useState<SupportTicket[]>([]);
  const [ticketFilter, setTicketFilter] = useState<TicketStatusFilter>('open');
  const [loadingTickets, setLoadingTickets] = useState(false);
  const [updatingTicketId, setUpdatingTicketId] = useState<string | null>(null);
  const [resolutionNotes, setResolutionNotes] = useState<Record<string, string>>({});

  // Audit & Backup state
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [loadingAudit, setLoadingAudit] = useState(false);
  const [auditSearch, setAuditSearch] = useState('');
  const [exportingBackup, setExportingBackup] = useState(false);

  const fetchHealth = useCallback(async () => {
    setLoadingHealth(true);
    try {
      const res = await fetch('/api/admin/reconciliation/health', {
        credentials: 'include',
        headers: getAuthHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || 'Unable to load operations health.');
      setHealth(data);
    } catch (err: any) {
      setGlobalNotice({ type: 'error', text: err?.message || 'Failed to load health summary.' });
    } finally {
      setLoadingHealth(false);
    }
  }, []);

  const fetchTickets = useCallback(async (status: TicketStatusFilter = ticketFilter) => {
    setLoadingTickets(true);
    try {
      const res = await fetch(`/api/admin/support-requests?status=${encodeURIComponent(status)}`, {
        credentials: 'include',
        headers: getAuthHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || 'Unable to load support queue.');
      setTickets(Array.isArray(data.tickets) ? data.tickets : []);
    } catch (err: any) {
      setGlobalNotice({ type: 'error', text: err?.message || 'Failed to load support requests.' });
    } finally {
      setLoadingTickets(false);
    }
  }, [ticketFilter]);

  const fetchAuditLogs = useCallback(async () => {
    setLoadingAudit(true);
    try {
      const res = await fetch('/api/admin/reconciliation/audit-log?limit=150', {
        credentials: 'include',
        headers: getAuthHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || 'Unable to load audit trail.');
      setAuditLogs(Array.isArray(data.logs) ? data.logs : []);
    } catch (err: any) {
      setGlobalNotice({ type: 'error', text: err?.message || 'Failed to load audit logs.' });
    } finally {
      setLoadingAudit(false);
    }
  }, []);

  useEffect(() => {
    fetchHealth();
  }, [fetchHealth]);

  useEffect(() => {
    if (subTab === 'queue') fetchTickets(ticketFilter);
    if (subTab === 'audit') fetchAuditLogs();
    if (subTab === 'health') fetchHealth();
  }, [subTab, ticketFilter, fetchTickets, fetchAuditLogs, fetchHealth]);

  const runInspect = async (override?: { txId?: string; customerId?: string; provider?: 'auto' | 'paypal' | 'razorpay'; targetUid?: string }) => {
    const tx = (override?.txId ?? searchTxId).trim();
    const cust = (override?.customerId ?? searchCustomerId).trim();
    const prov = override?.provider ?? searchProvider;

    if (!tx && !cust) {
      setInspectError('Enter a PayPal/Razorpay Transaction, Order, Subscription ID, or Payer ID to inspect.');
      return;
    }

    setInspecting(true);
    setInspectError(null);
    setRepairFeedback(null);
    try {
      const res = await fetch('/api/admin/reconciliation/inspect', {
        method: 'POST',
        credentials: 'include',
        headers: {
          ...getAuthHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          transactionId: tx || undefined,
          providerCustomerId: cust || undefined,
          provider: prov,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || 'Inspection failed.');
      setInspectResult(data);
      if (override?.targetUid) {
        setRepairTargetUserId(override.targetUid);
      } else if (data.linkedUser?.userId) {
        setRepairTargetUserId(data.linkedUser.userId);
      }
      if (data.providerChecked === 'paypal' || data.providerChecked === 'razorpay') {
        setRepairProvider(data.providerChecked);
      }
    } catch (err: any) {
      setInspectError(err?.message || 'Unable to inspect record.');
    } finally {
      setInspecting(false);
    }
  };

  const handleInspectSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    runInspect();
  };

  const handleRepairSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const tx = (searchTxId || inspectResult?.providerRecord?.transactionId || '').trim();
    if (!tx || !repairTargetUserId.trim() || repairReason.trim().length < 5) {
      setRepairFeedback({
        type: 'error',
        text: 'Provide the verified Transaction ID, target permanent Account ID, and an audit reason (at least 5 characters).',
      });
      return;
    }

    setRepairing(true);
    setRepairFeedback(null);
    try {
      const res = await fetch('/api/admin/reconciliation/repair', {
        method: 'POST',
        credentials: 'include',
        headers: {
          ...getAuthHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          transactionId: tx,
          targetUserId: repairTargetUserId.trim(),
          provider: repairProvider,
          reason: repairReason.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        throw new Error(data.message || data.code || 'Repair could not be completed.');
      }
      setRepairFeedback({ type: 'success', text: data.message || 'Subscription verified and repaired atomically.' });
      setRepairReason('');
      await Promise.all([runInspect({ txId: tx }), fetchHealth(), fetchAuditLogs()]);
    } catch (err: any) {
      setRepairFeedback({ type: 'error', text: err?.message || 'Failed to repair subscription.' });
    } finally {
      setRepairing(false);
    }
  };

  const handleRunBatchReconcile = async () => {
    setRunningBatch(true);
    setGlobalNotice(null);
    try {
      const res = await fetch('/api/admin/reconciliation/run-batch', {
        method: 'POST',
        credentials: 'include',
        headers: {
          ...getAuthHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ maxRecords: 100 }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.message || 'Batch reconciliation failed.');
      const r = data.run;
      setGlobalNotice({
        type: 'success',
        text: `Reconciliation completed: checked ${r.checkedCount}, updated ${r.updatedCount}, mismatches ${r.mismatchesFound}, preserved on outage ${r.preservedOnOutageCount}.`,
      });
      await Promise.all([fetchHealth(), fetchAuditLogs()]);
    } catch (err: any) {
      setGlobalNotice({ type: 'error', text: err?.message || 'Batch reconciliation failed.' });
    } finally {
      setRunningBatch(false);
    }
  };

  const handleUpdateTicketStatus = async (ticket: SupportTicket, nextStatus: 'in_review' | 'resolved' | 'declined') => {
    setUpdatingTicketId(ticket.ticketId);
    setGlobalNotice(null);
    try {
      const note = (resolutionNotes[ticket.ticketId] || '').trim();
      const res = await fetch(`/api/admin/support-requests/${encodeURIComponent(ticket.ticketId)}`, {
        method: 'PATCH',
        credentials: 'include',
        headers: {
          ...getAuthHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          status: nextStatus,
          resolutionNote: note || `Marked ${nextStatus} via Admin Operations Console`,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || 'Unable to update support ticket.');
      setGlobalNotice({ type: 'success', text: `Ticket ${ticket.referenceCode} marked as ${nextStatus.replace('_', ' ')}.` });
      await Promise.all([fetchTickets(ticketFilter), fetchHealth()]);
    } catch (err: any) {
      setGlobalNotice({ type: 'error', text: err?.message || 'Failed to update ticket.' });
    } finally {
      setUpdatingTicketId(null);
    }
  };

  const handleInspectTicket = (ticket: SupportTicket) => {
    const prov: 'auto' | 'paypal' | 'razorpay' =
      ticket.provider === 'paypal' || ticket.provider === 'razorpay' ? ticket.provider : 'auto';
    setSearchTxId(ticket.transactionId);
    setSearchCustomerId('');
    setSearchProvider(prov);
    setRepairTargetUserId(ticket.userId);
    setRepairReason(`Verified ticket ${ticket.referenceCode} for ${ticket.userEmail || ticket.userId}`);
    setSubTab('inspector');
    runInspect({ txId: ticket.transactionId, provider: prov, targetUid: ticket.userId });
  };

  const handleExportBackup = async () => {
    setExportingBackup(true);
    setGlobalNotice(null);
    try {
      const res = await fetch('/api/admin/backup/export', {
        credentials: 'include',
        headers: getAuthHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || 'Backup export failed.');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `studyplanner-backup-${data.snapshotId || Date.now()}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setGlobalNotice({
        type: 'success',
        text: `Exported verified backup ${data.snapshotId} (${data.counts?.users ?? 0} users, ${data.counts?.subscriptions ?? 0} subscriptions).`,
      });
      fetchAuditLogs();
    } catch (err: any) {
      setGlobalNotice({ type: 'error', text: err?.message || 'Unable to export backup snapshot.' });
    } finally {
      setExportingBackup(false);
    }
  };

  const filteredAuditLogs = auditLogs.filter((entry) => {
    const q = auditSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      entry.action.toLowerCase().includes(q) ||
      entry.actorEmail.toLowerCase().includes(q) ||
      (entry.transactionId || '').toLowerCase().includes(q) ||
      (entry.targetUserId || '').toLowerCase().includes(q) ||
      entry.outcome.toLowerCase().includes(q) ||
      entry.reason.toLowerCase().includes(q)
    );
  });

  return (
    <div className="max-w-6xl mx-auto space-y-6 pb-8">
      {/* Top Bar Contract: Breadcrumb left + single primary action right */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-4 border-b border-[#E1E3E1]">
        <div className="min-w-0">
          <div className="text-xs text-[#49454F] flex items-center gap-1.5">
            <span>Admin</span>
            <span aria-hidden="true">/</span>
            <span className="text-[#1D1B20] font-semibold">Subscription Operations</span>
          </div>
          <h2 className="text-2xl font-bold tracking-tight text-[#1D1B20] mt-1">
            Subscription Reliability & Reconciliation
          </h2>
          <p className="text-sm text-[#49454F] mt-1">
            Verify live PayPal and Razorpay receipts, resolve customer escalation requests, and monitor daily reconciliation health.
          </p>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => {
              fetchHealth();
              if (subTab === 'queue') fetchTickets(ticketFilter);
              if (subTab === 'audit') fetchAuditLogs();
            }}
            disabled={loadingHealth}
            className="px-3.5 py-2 bg-white hover:bg-slate-50 border border-[#E1E3E1] text-[#1D1B20] text-xs font-semibold rounded-lg inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingHealth ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={handleRunBatchReconcile}
            disabled={runningBatch}
            className="px-4 py-2 bg-[#6750A4] hover:bg-[#523d8c] text-white text-xs font-semibold rounded-lg inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            {runningBatch ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5" />}
            <span>Run Reconciliation Now</span>
          </button>
        </div>
      </div>

      {/* Live Operational KPI Strip (Unboxed single-elevation grid with tabular numerals) */}
      <div className="bg-white border border-[#E1E3E1] rounded-xl grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-[#E1E3E1]">
        <div className="p-4">
          <div className="text-xs text-[#49454F]">Active & Paid-Through</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-[#1D1B20]">
            {loadingHealth && !health ? '—' : (health?.subscriptions.active ?? 0) + (health?.subscriptions.cancelledButStillPaid ?? 0)}
          </div>
          <div className="mt-1 text-xs text-[#49454F] font-mono tabular-nums">
            {health?.subscriptions.active ?? 0} active · {health?.subscriptions.cancelledButStillPaid ?? 0} paid-through
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-[#49454F]">Open Escalation Tickets</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-[#1D1B20]">
            {loadingHealth && !health ? '—' : health?.supportQueue.openCount ?? 0}
          </div>
          <div className="mt-1 text-xs text-[#49454F] font-mono tabular-nums">
            {health?.supportQueue.inReviewCount ?? 0} in review · {health?.supportQueue.resolvedCount ?? 0} resolved
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-[#49454F]">Webhooks (24h)</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-[#1D1B20]">
            {loadingHealth && !health ? '—' : health?.webhooks.last24hCount ?? 0}
          </div>
          <div
            className={`mt-1 text-xs font-mono tabular-nums ${
              (health?.webhooks.last24hSignatureFailures ?? 0) > 0 ? 'text-red-700 font-semibold' : 'text-[#49454F]'
            }`}
          >
            {health?.webhooks.last24hSignatureFailures ?? 0} signature failures · {health?.webhooks.totalEvents ?? 0} total
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-[#49454F]">Last Daily Sync</div>
          <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-[#1D1B20] truncate">
            {loadingHealth && !health ? '—' : formatDateTime(health?.reconciliation.lastRunAt)}
          </div>
          <div className="mt-1 text-xs text-[#49454F] truncate">
            {health?.persistentStoreConfigured ? 'Firestore connected' : 'Firestore not configured'}
          </div>
        </div>
      </div>

      {globalNotice && (
        <div
          className={`px-4 py-3 rounded-xl border text-xs flex items-center justify-between gap-3 ${
            globalNotice.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-red-50 border-red-200 text-red-800'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {globalNotice.type === 'success' ? (
              <Check className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
            )}
            <span>{globalNotice.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setGlobalNotice(null)}
            className="text-xs font-semibold underline cursor-pointer shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Segmented Workspace Navigation */}
      <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg w-fit max-w-full overflow-x-auto">
        {[
          { id: 'inspector', label: 'Customer Inspector & Repair' },
          { id: 'queue', label: `Escalation Queue (${health?.supportQueue.openCount ?? 0})` },
          { id: 'health', label: 'Webhook Health & Daily Sync' },
          { id: 'audit', label: 'Audit Trail & Backups' },
        ].map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setSubTab(tab.id as AdminSubTab)}
            className={`px-3.5 py-2 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              subTab === tab.id
                ? 'bg-white text-[#1D1B20] shadow-xs'
                : 'text-[#49454F] hover:text-[#1D1B20]'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* TAB 1: CUSTOMER INSPECTOR & REPAIR */}
      {subTab === 'inspector' && (
        <div className="space-y-6">
          <form onSubmit={handleInspectSubmit} className="bg-white border border-[#E1E3E1] rounded-xl p-5 space-y-4">
            <div>
              <h3 className="text-base font-semibold text-[#1D1B20]">Inspect Customer Payment & Subscription</h3>
              <p className="text-xs text-[#49454F] mt-0.5">
                Queries PayPal or Razorpay directly and compares live provider truth against Firestore. Read-only until you explicitly run a verified repair.
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
              <div className="md:col-span-5">
                <label className="block text-xs font-medium text-[#49454F] mb-1">
                  Transaction, Order, or Subscription ID
                </label>
                <input
                  type="text"
                  value={searchTxId}
                  onChange={(e) => setSearchTxId(e.target.value)}
                  placeholder="e.g. 30C21591C7280032W, I-..., pay_..."
                  className="w-full px-3 py-2 border border-[#E1E3E1] rounded-lg text-xs font-mono text-[#1D1B20] focus:outline-none focus:border-[#6750A4]"
                />
              </div>

              <div className="md:col-span-3">
                <label className="block text-xs font-medium text-[#49454F] mb-1">
                  Provider Customer / Payer ID (optional)
                </label>
                <input
                  type="text"
                  value={searchCustomerId}
                  onChange={(e) => setSearchCustomerId(e.target.value)}
                  placeholder="e.g. PAYERID..."
                  className="w-full px-3 py-2 border border-[#E1E3E1] rounded-lg text-xs font-mono text-[#1D1B20] focus:outline-none focus:border-[#6750A4]"
                />
              </div>

              <div className="md:col-span-2">
                <label className="block text-xs font-medium text-[#49454F] mb-1">Provider</label>
                <select
                  value={searchProvider}
                  onChange={(e) => setSearchProvider(e.target.value as 'auto' | 'paypal' | 'razorpay')}
                  className="w-full px-3 py-2 border border-[#E1E3E1] rounded-lg text-xs text-[#1D1B20] bg-white focus:outline-none focus:border-[#6750A4]"
                >
                  <option value="auto">Auto-detect</option>
                  <option value="paypal">PayPal</option>
                  <option value="razorpay">Razorpay</option>
                </select>
              </div>

              <div className="md:col-span-2 flex items-end">
                <button
                  type="submit"
                  disabled={inspecting}
                  className="w-full px-4 py-2 bg-[#6750A4] hover:bg-[#523d8c] text-white text-xs font-semibold rounded-lg inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {inspecting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
                  <span>Inspect</span>
                </button>
              </div>
            </div>

            {inspectError && (
              <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2 flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{inspectError}</span>
              </div>
            )}
          </form>

          {inspectResult && (
            <div className="bg-white border border-[#E1E3E1] rounded-xl divide-y divide-[#E1E3E1]">
              {/* Findings Summary */}
              <div className="p-5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-[#49454F]">Findings:</span>
                    {inspectResult.findings.map((f, idx) => (
                      <React.Fragment key={f}>
                        {idx > 0 && <span className="text-slate-300" aria-hidden="true">·</span>}
                        <span className={findingToneClass(f)}>{formatFindingLabel(f)}</span>
                      </React.Fragment>
                    ))}
                  </div>
                  <span className="text-xs font-mono tabular-nums text-[#49454F]">
                    Audit ID: {inspectResult.auditId}
                  </span>
                </div>
                <p className="text-xs text-[#1D1B20]">{inspectResult.recommendedAction}</p>
              </div>

              {/* Side-by-Side Comparison */}
              <div className="grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-[#E1E3E1]">
                <div className="p-5 space-y-3">
                  <div className="flex items-center justify-between text-xs">
                    <h4 className="font-semibold text-[#1D1B20]">Authoritative Provider Record</h4>
                    <span className="font-mono text-[#49454F]">
                      {inspectResult.providerChecked} · {inspectResult.providerStatus}
                    </span>
                  </div>
                  {inspectResult.providerRecord ? (
                    <dl className="grid grid-cols-2 gap-y-2 gap-x-4 text-xs">
                      <div>
                        <dt className="text-[#49454F]">Transaction ID</dt>
                        <dd className="font-mono tabular-nums text-[#1D1B20] break-all">
                          {inspectResult.providerRecord.transactionId || '—'}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[#49454F]">Plan & Gross Amount</dt>
                        <dd className="font-mono tabular-nums text-[#1D1B20]">
                          {inspectResult.providerRecord.plan || '—'} · {inspectResult.providerRecord.grossAmount ?? '—'}{' '}
                          {inspectResult.providerRecord.currency || ''}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[#49454F]">Provider Status</dt>
                        <dd className="font-medium text-[#1D1B20]">
                          {inspectResult.providerRecord.subscriptionStatus || '—'} ({inspectResult.providerRecord.paymentStatus || '—'})
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[#49454F]">Paid Through</dt>
                        <dd className="font-mono tabular-nums text-[#1D1B20]">
                          {formatDateTime(inspectResult.providerRecord.expiryDate)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[#49454F]">Payer Email</dt>
                        <dd className="text-[#1D1B20] break-all">{inspectResult.providerRecord.payerEmail || '—'}</dd>
                      </div>
                      <div>
                        <dt className="text-[#49454F]">Payer / Customer ID</dt>
                        <dd className="font-mono text-[#1D1B20] break-all">
                          {inspectResult.providerRecord.payerId || inspectResult.providerRecord.providerCustomerId || '—'}
                        </dd>
                      </div>
                    </dl>
                  ) : (
                    <p className="text-xs text-[#49454F]">
                      No verified active record returned by {inspectResult.providerChecked}.
                    </p>
                  )}
                </div>

                <div className="p-5 space-y-3">
                  <div className="flex items-center justify-between text-xs">
                    <h4 className="font-semibold text-[#1D1B20]">Firestore Internal Record</h4>
                    <span className="font-mono text-[#49454F]">
                      Locks: {inspectResult.internalTransactionLocks.length}
                    </span>
                  </div>
                  {inspectResult.internalRecord ? (
                    <dl className="grid grid-cols-2 gap-y-2 gap-x-4 text-xs">
                      <div>
                        <dt className="text-[#49454F]">Permanent Account ID</dt>
                        <dd className="font-mono tabular-nums text-[#1D1B20] break-all">
                          {inspectResult.internalRecord.userId}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[#49454F]">Linked Account Email</dt>
                        <dd className="text-[#1D1B20] break-all">
                          {inspectResult.linkedUser?.email || inspectResult.internalRecord.userEmail || '—'}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[#49454F]">Internal Status</dt>
                        <dd className="font-medium text-[#1D1B20]">
                          {inspectResult.internalRecord.entitlementStatus || inspectResult.internalRecord.subscriptionStatus}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[#49454F]">Paid Through</dt>
                        <dd className="font-mono tabular-nums text-[#1D1B20]">
                          {formatDateTime(inspectResult.internalRecord.expiryDate)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[#49454F]">Subscription Record ID</dt>
                        <dd className="font-mono text-[#1D1B20] break-all">
                          {inspectResult.internalRecord.subscriptionRecordId || '—'}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[#49454F]">Source</dt>
                        <dd className="font-mono text-[#1D1B20] break-all">
                          {inspectResult.internalRecord.source || '—'}
                        </dd>
                      </div>
                    </dl>
                  ) : (
                    <p className="text-xs text-[#49454F]">
                      No internal Firestore subscription record is currently linked to this identifier.
                    </p>
                  )}
                </div>
              </div>

              {/* Verified Repair Form */}
              <form onSubmit={handleRepairSubmit} className="p-5 space-y-3 bg-[#F7F9FC]/60">
                <div>
                  <h4 className="text-sm font-semibold text-[#1D1B20]">Verify & Repair Subscription Linkage</h4>
                  <p className="text-xs text-[#49454F]">
                    Re-verifies directly with {repairProvider === 'paypal' ? 'PayPal' : 'Razorpay'} before committing atomically to Firestore and writing an immutable audit entry. Refunded, reversed, pending, or unverified payments are always blocked.
                  </p>
                </div>

                {repairFeedback && (
                  <div
                    className={`px-3 py-2 rounded-lg border text-xs flex items-center gap-2 ${
                      repairFeedback.type === 'success'
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                        : 'bg-red-50 border-red-200 text-red-800'
                    }`}
                  >
                    {repairFeedback.type === 'success' ? (
                      <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                    ) : (
                      <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
                    )}
                    <span>{repairFeedback.text}</span>
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
                  <div className="md:col-span-4">
                    <label className="block text-xs font-medium text-[#49454F] mb-1">Target Permanent Account ID</label>
                    <input
                      type="text"
                      value={repairTargetUserId}
                      onChange={(e) => setRepairTargetUserId(e.target.value)}
                      placeholder="usr_..."
                      className="w-full px-3 py-2 bg-white border border-[#E1E3E1] rounded-lg text-xs font-mono text-[#1D1B20] focus:outline-none focus:border-[#6750A4]"
                    />
                  </div>
                  <div className="md:col-span-2">
                    <label className="block text-xs font-medium text-[#49454F] mb-1">Provider</label>
                    <select
                      value={repairProvider}
                      onChange={(e) => setRepairProvider(e.target.value as 'paypal' | 'razorpay')}
                      className="w-full px-3 py-2 bg-white border border-[#E1E3E1] rounded-lg text-xs text-[#1D1B20] focus:outline-none focus:border-[#6750A4]"
                    >
                      <option value="paypal">PayPal</option>
                      <option value="razorpay">Razorpay</option>
                    </select>
                  </div>
                  <div className="md:col-span-4">
                    <label className="block text-xs font-medium text-[#49454F] mb-1">Audit Reason (required)</label>
                    <input
                      type="text"
                      value={repairReason}
                      onChange={(e) => setRepairReason(e.target.value)}
                      placeholder="e.g. Verified PayPal receipt missing internal record"
                      className="w-full px-3 py-2 bg-white border border-[#E1E3E1] rounded-lg text-xs text-[#1D1B20] focus:outline-none focus:border-[#6750A4]"
                    />
                  </div>
                  <div className="md:col-span-2 flex items-end">
                    <button
                      type="submit"
                      disabled={repairing}
                      className="w-full px-3.5 py-2 bg-[#1D1B20] hover:bg-black text-white text-xs font-semibold rounded-lg inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      {repairing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5" />}
                      <span>Repair</span>
                    </button>
                  </div>
                </div>
              </form>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: CUSTOMER RESTORE ESCALATION QUEUE */}
      {subTab === 'queue' && (
        <div className="bg-white border border-[#E1E3E1] rounded-xl overflow-hidden">
          <div className="p-4 border-b border-[#E1E3E1] flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-semibold text-[#1D1B20]">Customer Verification Requests</h3>
              <p className="text-xs text-[#49454F]">
                Submitted directly from the Restore Premium modal when an automatic lookup cannot match a receipt.
              </p>
            </div>
            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
              {(['open', 'in_review', 'resolved', 'declined', 'all'] as TicketStatusFilter[]).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setTicketFilter(st)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md cursor-pointer whitespace-nowrap ${
                    ticketFilter === st ? 'bg-white text-[#1D1B20] shadow-xs' : 'text-[#49454F] hover:text-[#1D1B20]'
                  }`}
                >
                  {st === 'in_review' ? 'In Review' : st.charAt(0).toUpperCase() + st.slice(1)}
                </button>
              ))}
            </div>
          </div>

          {loadingTickets ? (
            <div className="p-6 space-y-3">
              {[1, 2, 3].map((n) => (
                <div key={n} className="h-10 bg-slate-100 rounded-lg animate-pulse" />
              ))}
            </div>
          ) : tickets.length === 0 ? (
            <div className="p-10 text-center space-y-1">
              <p className="text-sm font-medium text-[#1D1B20]">No verification requests in this view</p>
              <p className="text-xs text-[#49454F]">
                When a customer submits an unmatched receipt from the Restore modal, it will appear here with their permanent Account ID.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-[#E1E3E1]">
              {tickets.map((ticket) => (
                <div key={ticket.ticketId} className="p-4 hover:bg-[#F7F9FC]/60 transition-colors space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-mono font-bold text-[#1D1B20]">{ticket.referenceCode}</span>
                        <span className="text-slate-300" aria-hidden="true">·</span>
                        <span className="font-mono text-[#1D1B20]">{ticket.transactionId}</span>
                        <span className="text-slate-300" aria-hidden="true">·</span>
                        <span className="text-[#49454F]">{ticket.provider}</span>
                        <span className="text-slate-300" aria-hidden="true">·</span>
                        <span
                          className={
                            ticket.status === 'resolved'
                              ? 'text-emerald-700 font-semibold'
                              : ticket.status === 'declined'
                                ? 'text-red-700 font-semibold'
                                : 'text-amber-700 font-semibold'
                          }
                        >
                          {ticket.status === 'in_review' ? 'In Review' : ticket.status.charAt(0).toUpperCase() + ticket.status.slice(1)}
                        </span>
                      </div>
                      <div className="text-xs text-[#49454F] flex flex-wrap items-center gap-2 font-mono tabular-nums">
                        <span>Account: {ticket.userId}</span>
                        <span aria-hidden="true">·</span>
                        <span>{ticket.userEmail || 'No email'}</span>
                        <span aria-hidden="true">·</span>
                        <span>{formatDateTime(ticket.createdAt)}</span>
                      </div>
                      {ticket.note && <p className="text-xs text-[#1D1B20] pt-0.5">{ticket.note}</p>}
                      {ticket.resolutionNote && (
                        <p className="text-xs text-emerald-800 pt-0.5">
                          Resolution: {ticket.resolutionNote} ({ticket.resolvedBy || 'Admin'})
                        </p>
                      )}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleInspectTicket(ticket)}
                        className="px-3 py-1.5 bg-[#6750A4] hover:bg-[#523d8c] text-white text-xs font-semibold rounded-lg inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                      >
                        <span>Inspect Receipt</span>
                        <ArrowRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {ticket.status !== 'resolved' && ticket.status !== 'declined' && (
                    <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-1">
                      <input
                        type="text"
                        value={resolutionNotes[ticket.ticketId] || ''}
                        onChange={(e) =>
                          setResolutionNotes((prev) => ({ ...prev, [ticket.ticketId]: e.target.value }))
                        }
                        placeholder="Resolution note (e.g. Verified PayPal capture and linked Premium)"
                        className="flex-1 px-3 py-1.5 bg-white border border-[#E1E3E1] rounded-lg text-xs text-[#1D1B20] focus:outline-none focus:border-[#6750A4]"
                      />
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={updatingTicketId === ticket.ticketId}
                          onClick={() => handleUpdateTicketStatus(ticket, 'resolved')}
                          className="px-3 py-1.5 bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold rounded-lg cursor-pointer whitespace-nowrap disabled:opacity-50"
                        >
                          Mark Resolved
                        </button>
                        <button
                          type="button"
                          disabled={updatingTicketId === ticket.ticketId}
                          onClick={() => handleUpdateTicketStatus(ticket, 'declined')}
                          className="px-3 py-1.5 bg-white hover:bg-red-50 border border-[#E1E3E1] text-red-700 text-xs font-semibold rounded-lg cursor-pointer whitespace-nowrap disabled:opacity-50"
                        >
                          Decline
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* TAB 3: WEBHOOK HEALTH & DAILY SYNC */}
      {subTab === 'health' && (
        <div className="space-y-6">
          <div className="bg-white border border-[#E1E3E1] rounded-xl p-5 grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="space-y-1">
              <div className="text-xs text-[#49454F]">Last Verified PayPal Webhook</div>
              <div className="text-sm font-mono tabular-nums font-semibold text-[#1D1B20]">
                {formatDateTime(health?.webhooks.lastPaypalEventAt)}
              </div>
              <div className="text-xs text-[#49454F]">Endpoint: /api/webhooks/paypal</div>
            </div>
            <div className="space-y-1">
              <div className="text-xs text-[#49454F]">Last Verified Razorpay Webhook</div>
              <div className="text-sm font-mono tabular-nums font-semibold text-[#1D1B20]">
                {formatDateTime(health?.webhooks.lastRazorpayEventAt)}
              </div>
              <div className="text-xs text-[#49454F]">Endpoint: /api/webhooks/razorpay</div>
            </div>
          </div>

          {/* Daily & Manual Reconciliation Runs */}
          <div className="bg-white border border-[#E1E3E1] rounded-xl overflow-hidden">
            <div className="p-4 border-b border-[#E1E3E1] flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Clock className="w-4 h-4 text-[#49454F]" />
                <h3 className="text-sm font-semibold text-[#1D1B20]">Recent Automated & Manual Reconciliation Runs</h3>
              </div>
              <span className="text-xs text-[#49454F] font-mono">Daily Cron: 03:00 UTC</span>
            </div>

            {!health?.reconciliation.recentRuns.length ? (
              <div className="p-8 text-center text-xs text-[#49454F]">
                No reconciliation runs recorded yet. Click "Run Reconciliation Now" above to verify active PayPal and Razorpay records.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#F7F9FC] border-b border-[#E1E3E1] text-[#49454F]">
                    <tr>
                      <th className="py-2.5 px-4 font-semibold">Run ID</th>
                      <th className="py-2.5 px-4 font-semibold">Trigger</th>
                      <th className="py-2.5 px-4 font-semibold text-right">Checked</th>
                      <th className="py-2.5 px-4 font-semibold text-right">Updated</th>
                      <th className="py-2.5 px-4 font-semibold text-right">Mismatches</th>
                      <th className="py-2.5 px-4 font-semibold text-right">Outage Preserved</th>
                      <th className="py-2.5 px-4 font-semibold text-right">Completed</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E1E3E1]">
                    {health.reconciliation.recentRuns.map((run) => (
                      <tr key={run.runId} className="hover:bg-[#F7F9FC]/60">
                        <td className="py-2.5 px-4 font-mono text-[#1D1B20]">{run.runId}</td>
                        <td className="py-2.5 px-4 text-[#49454F]">
                          {run.trigger === 'cron' ? 'Daily Cron' : 'Admin Manual'} · {run.actorEmail}
                        </td>
                        <td className="py-2.5 px-4 font-mono tabular-nums text-right text-[#1D1B20]">{run.checkedCount}</td>
                        <td className="py-2.5 px-4 font-mono tabular-nums text-right text-[#1D1B20]">{run.updatedCount}</td>
                        <td className="py-2.5 px-4 font-mono tabular-nums text-right text-[#1D1B20]">{run.mismatchesFound}</td>
                        <td className="py-2.5 px-4 font-mono tabular-nums text-right text-[#1D1B20]">{run.preservedOnOutageCount}</td>
                        <td className="py-2.5 px-4 font-mono tabular-nums text-right text-[#49454F]">
                          {formatDateTime(run.completedAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Recent Webhook Events */}
          <div className="bg-white border border-[#E1E3E1] rounded-xl overflow-hidden">
            <div className="p-4 border-b border-[#E1E3E1]">
              <h3 className="text-sm font-semibold text-[#1D1B20]">Recent Webhook Deliveries</h3>
            </div>
            {!health?.webhooks.recentEvents.length ? (
              <div className="p-8 text-center text-xs text-[#49454F]">
                No webhook deliveries recorded in Firestore yet.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#F7F9FC] border-b border-[#E1E3E1] text-[#49454F]">
                    <tr>
                      <th className="py-2.5 px-4 font-semibold">Provider</th>
                      <th className="py-2.5 px-4 font-semibold">Event Type</th>
                      <th className="py-2.5 px-4 font-semibold">Signature</th>
                      <th className="py-2.5 px-4 font-semibold">Status & Outcome</th>
                      <th className="py-2.5 px-4 font-semibold text-right">Processed</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E1E3E1]">
                    {health.webhooks.recentEvents.map((ev) => (
                      <tr key={ev.eventKey} className="hover:bg-[#F7F9FC]/60">
                        <td className="py-2.5 px-4 font-medium text-[#1D1B20]">{ev.provider}</td>
                        <td className="py-2.5 px-4 font-mono text-[#1D1B20]">{ev.eventType}</td>
                        <td className="py-2.5 px-4">
                          <span className={ev.signatureValid ? 'text-emerald-700 font-semibold' : 'text-red-700 font-semibold'}>
                            {ev.signatureValid ? 'Verified' : 'Invalid'}
                          </span>
                        </td>
                        <td className="py-2.5 px-4 text-[#49454F]">
                          {ev.status}{ev.outcome ? ` · ${ev.outcome}` : ''}
                        </td>
                        <td className="py-2.5 px-4 font-mono tabular-nums text-right text-[#49454F]">
                          {formatDateTime(ev.processedAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 4: AUDIT TRAIL & BACKUPS */}
      {subTab === 'audit' && (
        <div className="space-y-6">
          <div className="bg-white border border-[#E1E3E1] rounded-xl p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="space-y-1">
              <h3 className="text-base font-semibold text-[#1D1B20]">Verified Point-in-Time Backup Snapshot</h3>
              <p className="text-xs text-[#49454F]">
                Exports users, workspaces, subscriptions, transaction ownership locks, webhook events, and pending orders with a SHA-256 integrity checksum before any major release.
              </p>
            </div>
            <button
              type="button"
              onClick={handleExportBackup}
              disabled={exportingBackup}
              className="px-4 py-2 bg-[#6750A4] hover:bg-[#523d8c] text-white text-xs font-semibold rounded-lg inline-flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              {exportingBackup ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
              <span>Export Verified Backup Snapshot</span>
            </button>
          </div>

          <div className="bg-white border border-[#E1E3E1] rounded-xl overflow-hidden">
            <div className="p-4 border-b border-[#E1E3E1] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="flex items-center gap-2">
                <FileText className="w-4 h-4 text-[#49454F]" />
                <h3 className="text-sm font-semibold text-[#1D1B20]">Immutable Administrative Audit Trail</h3>
              </div>
              <input
                type="text"
                value={auditSearch}
                onChange={(e) => setAuditSearch(e.target.value)}
                placeholder="Filter by action, Account ID, receipt, or outcome..."
                className="w-full sm:w-72 px-3 py-1.5 border border-[#E1E3E1] rounded-lg text-xs text-[#1D1B20] focus:outline-none focus:border-[#6750A4]"
              />
            </div>

            {loadingAudit ? (
              <div className="p-6 space-y-3">
                {[1, 2, 3].map((n) => (
                  <div key={n} className="h-10 bg-slate-100 rounded-lg animate-pulse" />
                ))}
              </div>
            ) : filteredAuditLogs.length === 0 ? (
              <div className="p-8 text-center text-xs text-[#49454F]">
                No administrative audit entries match this filter.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#F7F9FC] border-b border-[#E1E3E1] text-[#49454F]">
                    <tr>
                      <th className="py-2.5 px-4 font-semibold">Timestamp</th>
                      <th className="py-2.5 px-4 font-semibold">Action & Actor</th>
                      <th className="py-2.5 px-4 font-semibold">Receipt / Target Account</th>
                      <th className="py-2.5 px-4 font-semibold">Outcome & Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E1E3E1]">
                    {filteredAuditLogs.map((log) => (
                      <tr key={log.auditId} className="hover:bg-[#F7F9FC]/60">
                        <td className="py-2.5 px-4 font-mono tabular-nums text-[#49454F] whitespace-nowrap">
                          {formatDateTime(log.createdAt)}
                        </td>
                        <td className="py-2.5 px-4 text-[#1D1B20]">
                          <div className="font-semibold">{log.action}</div>
                          <div className="text-[#49454F]">{log.actorEmail}</div>
                        </td>
                        <td className="py-2.5 px-4 font-mono text-[#1D1B20]">
                          <div>{log.transactionId || '—'}</div>
                          <div className="text-[#49454F]">{log.targetUserId || '—'}</div>
                        </td>
                        <td className="py-2.5 px-4 text-[#1D1B20]">
                          <div className="font-mono text-[#49454F]">{log.outcome}</div>
                          <div className="text-[#1D1B20]">{log.reason}</div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
