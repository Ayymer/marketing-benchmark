import {
  type BrandInput,
  formatShortDate,
  formatUrlForDisplay,
  getStatusDisplay,
  LIBRARY_ITEM_STATUSES,
  type LibraryItemStatus,
  type ObservationRecord,
  SECURITY_INCIDENT_CATEGORIES,
  SECURITY_INCIDENT_SEVERITIES,
  type SecurityIncidentCategory,
  type SecurityIncidentItemRecord,
  type SecurityIncidentSeverity,
} from "@perca/core/shared";
import {
  Check,
  ExternalLink,
  Globe,
  Lock,
  Mail,
  Pencil,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Unlock,
  X,
} from "lucide-react";
import * as React from "react";
import { type AuthContextValue, useAuth } from "../../../auth";
import {
  ApiError,
  apiFetchJson,
  getActiveWorkspaceId,
} from "../../../lib/api-client";
import {
  NotraButton,
  NotraEmpty,
  NotraSpinner,
  NotraStatusBadge,
} from "../../notra/primitives";
import { asCommsMarTech } from "./adapters";
import { SafeExternalLink } from "./shared";

const INCIDENT_CATEGORY_LABELS: Record<SecurityIncidentCategory, string> = {
  outage: "Service Outage",
  regulator_sanction: "Regulatory Sanction",
  data_breach: "Data Breach",
  crisis_press: "Crisis Press",
  complaint_spike: "Complaint Spike",
  trust_posture: "Trust Posture",
  other: "Other",
};

const SEVERITY_STYLES: Record<SecurityIncidentSeverity, string> = {
  low: "border-slate-200 bg-slate-50 text-slate-700",
  medium: "border-amber-200 bg-amber-50 text-amber-900",
  high: "border-orange-200 bg-orange-50 text-orange-900",
  critical: "border-rose-300 bg-rose-50 text-rose-900 font-semibold",
};

interface SecurityIncidentFormState {
  id?: string;
  initialItem?: SecurityIncidentItemRecord;
  title: string;
  category: SecurityIncidentCategory;
  severity: SecurityIncidentSeverity;
  summary: string;
  sourceUrl: string;
  occurredAt: string;
  dateDirty: boolean;
  status: LibraryItemStatus;
  humanLocked: boolean;
}

const EMPTY_FORM: SecurityIncidentFormState = {
  title: "",
  category: "outage",
  severity: "medium",
  summary: "",
  sourceUrl: "",
  occurredAt: "",
  dateDirty: false,
  status: "published",
  humanLocked: false,
};

const pendingSecurityWritesByScope = new Map<string, Set<Promise<unknown>>>();

function trackSecurityWrite(scopeKey: string, promise: Promise<unknown>): void {
  let set = pendingSecurityWritesByScope.get(scopeKey);
  if (!set) {
    set = new Set();
    pendingSecurityWritesByScope.set(scopeKey, set);
  }
  set.add(promise);
  void promise.finally(() => {
    const cur = pendingSecurityWritesByScope.get(scopeKey);
    if (!cur) return;
    cur.delete(promise);
    if (cur.size === 0) pendingSecurityWritesByScope.delete(scopeKey);
  });
}

async function awaitPendingSecurityWrites(scopeKey: string): Promise<void> {
  while (true) {
    const pending = pendingSecurityWritesByScope.get(scopeKey);
    if (!pending || pending.size === 0) return;
    await Promise.allSettled(Array.from(pending));
  }
}

export interface BrandSecurityTabProps {
  projectId: string;
  brand: BrandInput;
  workspaceId?: string | null;
  canWrite?: boolean;
  trustObs?: ObservationRecord;
  devMode: boolean;
}

interface BrandSecurityTabInnerProps extends BrandSecurityTabProps {
  effectiveWorkspaceId: string | null;
}

function BrandSecurityTabInner({
  projectId,
  brand,
  effectiveWorkspaceId,
  canWrite = false,
  trustObs,
  devMode,
}: BrandSecurityTabInnerProps) {
  const trustVal = asCommsMarTech(trustObs);

  const [incidents, setIncidents] = React.useState<
    SecurityIncidentItemRecord[]
  >([]);
  const [loading, setLoading] = React.useState(true);
  const [severityFilter, setSeverityFilter] = React.useState<
    "all" | SecurityIncidentSeverity
  >("all");
  const [categoryFilter, setCategoryFilter] = React.useState<
    "all" | SecurityIncidentCategory
  >("all");

  const [formOpen, setFormOpen] = React.useState(false);
  const [form, setForm] = React.useState<SecurityIncidentFormState>(EMPTY_FORM);
  const [saving, setSaving] = React.useState(false);
  const [deletingId, setDeletingId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const scopeKey = `${effectiveWorkspaceId ?? "__none__"}::${projectId}::${brand.id}`;
  const mountedRef = React.useRef(true);
  const readGenRef = React.useRef(0);
  const writeVersionRef = React.useRef(0);
  const activeReadAbortRef = React.useRef<AbortController | null>(null);
  const loadingRef = React.useRef(true);
  loadingRef.current = loading;
  const editSessionRef = React.useRef(0);
  const draftRevRef = React.useRef(0);
  const activeFormIdRef = React.useRef<string | undefined>(undefined);
  activeFormIdRef.current = formOpen ? form.id : undefined;

  const baseUrl = `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/security-incidents`;

  function invalidateReadsForWrite(): boolean {
    const hadActiveRead =
      loadingRef.current || activeReadAbortRef.current !== null;
    writeVersionRef.current += 1;
    readGenRef.current += 1;
    activeReadAbortRef.current?.abort();
    activeReadAbortRef.current = null;
    return hadActiveRead;
  }

  function updateForm(
    updater:
      | SecurityIncidentFormState
      | ((prev: SecurityIncidentFormState) => SecurityIncidentFormState),
  ) {
    draftRevRef.current += 1;
    setForm(updater);
  }

  const loadIncidents = React.useCallback(async () => {
    activeReadAbortRef.current?.abort();
    const controller = new AbortController();
    activeReadAbortRef.current = controller;
    const myGen = ++readGenRef.current;

    setLoading(true);
    try {
      if (pendingSecurityWritesByScope.has(scopeKey)) {
        await awaitPendingSecurityWrites(scopeKey);
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          readGenRef.current !== myGen
        ) {
          return;
        }
      }
      const myWriteVer = writeVersionRef.current;
      const json = await apiFetchJson<{
        items?: SecurityIncidentItemRecord[];
      }>(baseUrl, {
        method: "GET",
        cache: "no-store",
        workspaceId: effectiveWorkspaceId,
        signal: controller.signal,
      });
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        readGenRef.current !== myGen ||
        writeVersionRef.current !== myWriteVer
      ) {
        return;
      }
      setIncidents(Array.isArray(json.items) ? json.items : []);
    } catch (err) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        readGenRef.current !== myGen
      ) {
        return;
      }
      setError(
        err instanceof Error
          ? err.message
          : "Failed to load security incidents",
      );
    } finally {
      if (
        mountedRef.current &&
        !controller.signal.aborted &&
        readGenRef.current === myGen
      ) {
        setLoading(false);
      }
    }
  }, [baseUrl, effectiveWorkspaceId, scopeKey]);

  React.useEffect(() => {
    mountedRef.current = true;
    void loadIncidents();

    return () => {
      mountedRef.current = false;
      readGenRef.current += 1;
      activeReadAbortRef.current?.abort();
    };
  }, [loadIncidents]);

  const visibleIncidents = React.useMemo(() => {
    return incidents.filter((item) => {
      if (severityFilter !== "all" && item.severity !== severityFilter) {
        return false;
      }
      if (categoryFilter !== "all" && item.category !== categoryFilter) {
        return false;
      }
      return true;
    });
  }, [incidents, severityFilter, categoryFilter]);

  function openNewForm() {
    if (!canWrite) return;
    editSessionRef.current += 1;
    draftRevRef.current += 1;
    setForm(EMPTY_FORM);
    setFormOpen(true);
    setError(null);
  }

  function openEditForm(item: SecurityIncidentItemRecord) {
    if (!canWrite) return;
    editSessionRef.current += 1;
    draftRevRef.current += 1;
    setForm({
      id: item.id,
      initialItem: item,
      title: item.title,
      category: item.category,
      severity: item.severity,
      summary: item.summary,
      sourceUrl: item.sourceUrl || "",
      occurredAt: item.occurredAt ? item.occurredAt.slice(0, 10) : "",
      dateDirty: false,
      status: item.status,
      humanLocked: item.humanLocked,
    });
    setFormOpen(true);
    setError(null);
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!canWrite) return;
    if (!form.title.trim()) {
      setError("Incident title is required.");
      return;
    }

    const capturedSession = editSessionRef.current;
    const capturedDraftRev = draftRevRef.current;
    const submittedId = form.id;

    let payload: Record<string, unknown>;
    if (!submittedId || !form.initialItem) {
      payload = {
        title: form.title.trim(),
        category: form.category,
        severity: form.severity,
        summary: form.summary.trim(),
        sourceUrl: form.sourceUrl.trim() || null,
        occurredAt: form.occurredAt.trim() || null,
        status: form.status,
        humanLocked: form.humanLocked,
      };
    } else {
      // P0.9: Send ONLY dirty fields plus expectedRevision so untouched ISO
      // timestamps and sanitized display fields are never overwritten.
      const orig = form.initialItem;
      const dirty: Record<string, unknown> = {};
      if (form.title.trim() !== orig.title) dirty.title = form.title.trim();
      if (form.category !== orig.category) dirty.category = form.category;
      if (form.severity !== orig.severity) dirty.severity = form.severity;
      if (form.summary.trim() !== orig.summary)
        dirty.summary = form.summary.trim();
      const nextUrl = form.sourceUrl.trim() || null;
      if (nextUrl !== (orig.sourceUrl || null)) dirty.sourceUrl = nextUrl;
      if (form.dateDirty) {
        dirty.occurredAt = form.occurredAt.trim() || null;
      }
      if (form.status !== orig.status) dirty.status = form.status;
      if (form.humanLocked !== orig.humanLocked) {
        dirty.humanLocked = form.humanLocked;
      }
      if (Object.keys(dirty).length === 0) {
        setFormOpen(false);
        return;
      }
      payload = {
        ...dirty,
        expectedRevision: orig.revision,
      };
    }

    invalidateReadsForWrite();
    setSaving(true);
    setError(null);
    const writePromise = (async () => {
      try {
        const targetUrl = submittedId
          ? `${baseUrl}/${encodeURIComponent(submittedId)}`
          : baseUrl;
        const res = await apiFetchJson<{ item: SecurityIncidentItemRecord }>(
          targetUrl,
          {
            method: submittedId ? "PATCH" : "POST",
            json: payload,
            workspaceId: effectiveWorkspaceId,
          },
        );
        if (!mountedRef.current) return;
        if (
          editSessionRef.current === capturedSession &&
          draftRevRef.current === capturedDraftRev
        ) {
          setFormOpen(false);
        } else if (editSessionRef.current === capturedSession && res.item) {
          setForm((prev) => ({
            ...prev,
            id: res.item.id,
            initialItem: res.item,
          }));
        }
      } catch (err) {
        if (!mountedRef.current) return;
        if (err instanceof ApiError && err.status === 409) {
          setError(
            `Revision conflict (409): ${err.message || "This incident was modified in another session. Reload to inspect the latest version."}`,
          );
        } else {
          setError(
            err instanceof Error ? err.message : "Failed to save incident",
          );
        }
      } finally {
        if (mountedRef.current) {
          setSaving(false);
        }
      }
    })();

    trackSecurityWrite(scopeKey, writePromise);
    await writePromise;
    if (mountedRef.current) {
      await loadIncidents();
    }
  }

  async function handleDelete(itemId: string) {
    if (!canWrite) return;
    invalidateReadsForWrite();
    setDeletingId(itemId);
    setError(null);
    const writePromise = (async () => {
      try {
        await apiFetchJson<{ deleted: boolean }>(
          `${baseUrl}/${encodeURIComponent(itemId)}`,
          {
            method: "DELETE",
            workspaceId: effectiveWorkspaceId,
          },
        );
        if (!mountedRef.current) return;
        if (activeFormIdRef.current === itemId) {
          editSessionRef.current += 1;
          setFormOpen(false);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setError(
          err instanceof Error ? err.message : "Failed to delete incident",
        );
      } finally {
        if (mountedRef.current) {
          setDeletingId(null);
        }
      }
    })();
    trackSecurityWrite(scopeKey, writePromise);
    await writePromise;
    if (mountedRef.current) {
      await loadIncidents();
    }
  }

  return (
    <div className="space-y-5">
      {/* 1. Website & Email Trust Posture (comms_martech observation) */}
      <div className="space-y-4 rounded-xl border border-border bg-card p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              Website &amp; Email Trust Status
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Public trust signals observed from {brand.name}&apos;s domain
              configuration and website access posture.
            </p>
          </div>
          {trustObs && (
            <NotraStatusBadge
              status={getStatusDisplay(trustObs.status, devMode).badgeStatus}
              label={getStatusDisplay(trustObs.status, devMode).label}
            />
          )}
        </div>

        {!trustObs ? (
          <p className="text-xs text-muted-foreground">
            Refresh data to check {brand.name}&apos;s email authentication and
            public website posture.
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-3.5 md:grid-cols-3">
            <div className="space-y-1.5 rounded-xl border border-border bg-background p-4">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Mail className="size-3.5 text-indigo-600" />
                  Email Authentication
                </span>
                <NotraStatusBadge
                  status={
                    trustVal.dns.spfPresent && trustVal.dns.dmarcPresent
                      ? "ok"
                      : "partial"
                  }
                  label={
                    trustVal.dns.spfPresent && trustVal.dns.dmarcPresent
                      ? "Protected"
                      : "Partial"
                  }
                />
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {trustVal.dns.dmarcPolicy === "reject"
                  ? "Strict anti-spoofing email protection is enforced for customer emails."
                  : trustVal.dns.dmarcPolicy === "quarantine"
                    ? "Suspicious lookalike emails are flagged and quarantined."
                    : trustVal.dns.dmarcPresent
                      ? "Email domain monitoring is enabled."
                      : "Public anti-spoofing policy was not detected."}
              </p>
            </div>

            <div className="space-y-1.5 rounded-xl border border-border bg-background p-4">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <ShieldCheck className="size-3.5 text-emerald-600" />
                  Website Access Posture
                </span>
                <NotraStatusBadge
                  status={trustVal.robotsTxt.reachable ? "ok" : "partial"}
                  label={trustVal.robotsTxt.reachable ? "Public" : "Protected"}
                />
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {trustVal.robotsTxt.reachable
                  ? "Public site crawling policy and sitemap are accessible."
                  : "Automated traffic protection limits public page checks."}
              </p>
            </div>

            <div className="space-y-1.5 rounded-xl border border-border bg-background p-4">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Globe className="size-3.5 text-sky-600" />
                  AI Crawler Rules
                </span>
                <span className="text-[11px] font-medium text-muted-foreground">
                  {trustVal.robotsTxt.aiBotsMentioned.length > 0
                    ? `${trustVal.robotsTxt.aiBotsMentioned.length} named`
                    : "Standard"}
                </span>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {trustVal.robotsTxt.aiBotsMentioned.length > 0
                  ? `Explicitly lists rules for ${trustVal.robotsTxt.aiBotsMentioned.slice(0, 3).join(", ")}.`
                  : "No specific AI crawler rules listed in the public crawler policy."}
              </p>
            </div>
          </div>
        )}
      </div>

      {/* 2. Live Security Incidents Library */}
      <div className="space-y-4 rounded-xl border border-border bg-card p-5 shadow-2xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <ShieldAlert className="size-4 text-rose-600" />
              <h3 className="text-sm font-semibold text-foreground">
                Security Incidents, Outages &amp; Regulatory Actions
              </h3>
              <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                {incidents.length} logged
              </span>
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Track public outages, CNIL/ACPR/AMF regulatory decisions, data
              breaches, and crisis coverage for {brand.name}.
            </p>
          </div>
          {canWrite && (
            <NotraButton
              type="button"
              variant="primary"
              size="sm"
              onClick={openNewForm}
            >
              <Plus className="size-3.5" />
              Log Incident
            </NotraButton>
          )}
        </div>

        {/* Severity & Category Filters */}
        <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => setSeverityFilter("all")}
              className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                severityFilter === "all"
                  ? "border-indigo-300 bg-indigo-50 text-indigo-900"
                  : "border-border bg-background text-muted-foreground hover:text-foreground"
              }`}
            >
              All severities
            </button>
            {SECURITY_INCIDENT_SEVERITIES.map((sev) => (
              <button
                key={sev}
                type="button"
                onClick={() => setSeverityFilter(sev)}
                className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[11px] font-medium capitalize transition-colors ${
                  severityFilter === sev
                    ? "border-indigo-300 bg-indigo-50 text-indigo-900"
                    : "border-border bg-background text-muted-foreground hover:text-foreground"
                }`}
              >
                {sev}
              </button>
            ))}
          </div>

          <select
            aria-label="Filter by incident category"
            value={categoryFilter}
            onChange={(e) =>
              setCategoryFilter(
                e.target.value as "all" | SecurityIncidentCategory,
              )
            }
            className="ml-auto rounded-lg border border-input bg-background px-2 py-1 text-[11px]"
          >
            <option value="all">All categories</option>
            {SECURITY_INCIDENT_CATEGORIES.map((cat) => (
              <option key={cat} value={cat}>
                {INCIDENT_CATEGORY_LABELS[cat]}
              </option>
            ))}
          </select>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
          >
            {error}
          </div>
        )}

        {canWrite && formOpen && (
          <form
            onSubmit={handleSave}
            className="space-y-3 rounded-xl border border-indigo-200 bg-indigo-50/30 p-4"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-indigo-950">
                {form.id ? "Edit Security Incident" : "Log Security Incident"}
              </span>
              <button
                type="button"
                aria-label="Close security incident form"
                onClick={() => {
                  editSessionRef.current += 1;
                  setFormOpen(false);
                }}
                className="cursor-pointer p-1 text-muted-foreground hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <label className="space-y-1 md:col-span-2">
                <span className="text-[11px] font-medium text-foreground">
                  Incident Title *
                </span>
                <input
                  required
                  value={form.title}
                  onChange={(e) =>
                    updateForm({ ...form, title: e.target.value })
                  }
                  placeholder={`e.g. ${brand.name} mobile app outage or CNIL formal notice`}
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  Category
                </span>
                <select
                  value={form.category}
                  onChange={(e) =>
                    updateForm({
                      ...form,
                      category: e.target.value as SecurityIncidentCategory,
                    })
                  }
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                >
                  {SECURITY_INCIDENT_CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>
                      {INCIDENT_CATEGORY_LABELS[cat]}
                    </option>
                  ))}
                </select>
              </label>

              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-foreground">
                    Severity
                  </span>
                  <select
                    value={form.severity}
                    onChange={(e) =>
                      updateForm({
                        ...form,
                        severity: e.target.value as SecurityIncidentSeverity,
                      })
                    }
                    className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                  >
                    {SECURITY_INCIDENT_SEVERITIES.map((sev) => (
                      <option key={sev} value={sev}>
                        {sev.charAt(0).toUpperCase() + sev.slice(1)}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-foreground">
                    Status
                  </span>
                  <select
                    value={form.status}
                    onChange={(e) =>
                      updateForm({
                        ...form,
                        status: e.target.value as LibraryItemStatus,
                      })
                    }
                    className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                  >
                    {LIBRARY_ITEM_STATUSES.map((st) => (
                      <option key={st} value={st}>
                        {st.charAt(0).toUpperCase() + st.slice(1)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  Source URL
                </span>
                <input
                  type="url"
                  value={form.sourceUrl}
                  onChange={(e) =>
                    updateForm({ ...form, sourceUrl: e.target.value })
                  }
                  placeholder="https://www.cnil.fr/..."
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 font-mono text-xs"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  Occurred Date
                </span>
                <input
                  type="date"
                  value={form.occurredAt}
                  onChange={(e) =>
                    updateForm({
                      ...form,
                      occurredAt: e.target.value,
                      dateDirty: true,
                    })
                  }
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>

              <label className="space-y-1 md:col-span-2">
                <span className="text-[11px] font-medium text-foreground">
                  Summary &amp; Impact
                </span>
                <textarea
                  rows={3}
                  value={form.summary}
                  onChange={(e) =>
                    updateForm({ ...form, summary: e.target.value })
                  }
                  placeholder="Timeline, customer impact, official response, or regulator fine details..."
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs leading-relaxed"
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button
                type="button"
                onClick={() =>
                  updateForm((prev) => ({
                    ...prev,
                    humanLocked: !prev.humanLocked,
                  }))
                }
                className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  form.humanLocked
                    ? "border-amber-200 bg-amber-50 text-amber-800"
                    : "border-border bg-background text-muted-foreground hover:text-foreground"
                }`}
              >
                {form.humanLocked ? (
                  <Lock className="size-3" />
                ) : (
                  <Unlock className="size-3" />
                )}
                {form.humanLocked ? "Human Locked" : "Unlocked"}
              </button>

              <div className="flex items-center gap-2">
                <NotraButton
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    editSessionRef.current += 1;
                    setFormOpen(false);
                  }}
                >
                  Cancel
                </NotraButton>
                <NotraButton
                  type="submit"
                  size="sm"
                  variant="primary"
                  disabled={saving}
                >
                  {saving ? <NotraSpinner /> : <Check className="size-3" />}
                  {form.id ? "Save Changes" : "Log Incident"}
                </NotraButton>
              </div>
            </div>
          </form>
        )}

        {loading ? (
          <p className="text-xs text-muted-foreground">
            Loading security incidents...
          </p>
        ) : incidents.length === 0 ? (
          <NotraEmpty
            icon={<ShieldCheck className="size-5 text-emerald-600" />}
            title="No security incidents logged"
            description={`Record public service outages, regulatory sanctions, data breaches, or crisis press for ${brand.name}.`}
            actions={
              canWrite ? (
                <NotraButton
                  type="button"
                  size="sm"
                  variant="primary"
                  onClick={openNewForm}
                >
                  <Plus className="size-3.5" />
                  Log First Incident
                </NotraButton>
              ) : undefined
            }
          />
        ) : visibleIncidents.length === 0 ? (
          <div className="space-y-2 rounded-xl border border-dashed border-border bg-muted/20 p-5 text-center">
            <p className="text-xs text-muted-foreground">
              No incidents match the active severity/category filters.
            </p>
            <NotraButton
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => {
                setSeverityFilter("all");
                setCategoryFilter("all");
              }}
            >
              Reset Filters
            </NotraButton>
          </div>
        ) : (
          <div className="space-y-2.5">
            {visibleIncidents.map((item) => (
              <article
                key={item.id}
                className="space-y-2 rounded-xl border border-border bg-background p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h4 className="text-xs font-semibold text-foreground">
                        {item.title}
                      </h4>
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-medium capitalize ${SEVERITY_STYLES[item.severity]}`}
                      >
                        {item.severity}
                      </span>
                      <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                        {INCIDENT_CATEGORY_LABELS[item.category]}
                      </span>
                      <NotraStatusBadge
                        status={
                          item.status === "published"
                            ? "ok"
                            : item.status === "draft"
                              ? "partial"
                              : "unavailable"
                        }
                        label={item.status}
                      />
                      {item.humanLocked && (
                        <span className="inline-flex items-center gap-0.5 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-800">
                          <Lock className="size-2.5" />
                          Locked
                        </span>
                      )}
                    </div>

                    {item.summary && (
                      <p className="whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground">
                        {item.summary}
                      </p>
                    )}
                  </div>

                  {canWrite && (
                    <div className="flex shrink-0 items-center gap-1">
                      <NotraButton
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`Edit incident ${item.title}`}
                        onClick={() => openEditForm(item)}
                      >
                        <Pencil className="size-3" />
                      </NotraButton>
                      <NotraButton
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`Delete incident ${item.title}`}
                        disabled={deletingId === item.id}
                        onClick={() => void handleDelete(item.id)}
                      >
                        <Trash2 className="size-3 text-rose-600" />
                      </NotraButton>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
                  <div className="flex flex-wrap items-center gap-2">
                    {item.sourceUrl && (
                      <SafeExternalLink
                        href={item.sourceUrl}
                        className="inline-flex items-center gap-1 font-medium text-indigo-700 hover:underline"
                      >
                        {formatUrlForDisplay(item.sourceUrl)}
                        <ExternalLink className="size-2.5" />
                      </SafeExternalLink>
                    )}
                    {item.occurredAt && (
                      <span>· {formatShortDate(item.occurredAt)}</span>
                    )}
                  </div>
                  <span className="text-[10px] capitalize">
                    Logged by {item.createdBy}
                  </span>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function BrandSecurityTab(props: BrandSecurityTabProps) {
  // P0.5 & P1-Sec.2: Subscribe to reactive AuthContext when workspaceId is omitted.
  let auth: AuthContextValue | null = null;
  try {
    // biome-ignore lint/correctness/useHookAtTopLevel: useAuth calls useContext unconditionally before throwing outside AuthProvider
    auth = useAuth();
  } catch {
    auth = null;
  }
  const effectiveWorkspaceId =
    props.workspaceId !== undefined
      ? props.workspaceId
      : auth
        ? auth.activeWorkspaceId
        : getActiveWorkspaceId();
  const sessionGen =
    props.workspaceId === undefined && auth ? auth.sessionGeneration : 0;
  const scopeKey = `${effectiveWorkspaceId ?? "__none__"}::${sessionGen}::${props.projectId}::${props.brand.id}`;

  return (
    <BrandSecurityTabInner
      key={scopeKey}
      {...props}
      effectiveWorkspaceId={effectiveWorkspaceId}
    />
  );
}

export default BrandSecurityTab;
