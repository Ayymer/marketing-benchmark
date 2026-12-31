import {
  formatRelativeTime,
  type ManualCaptureRecord,
  type ManualCaptureSlotConfig,
} from "@perca/core/shared";
import {
  Download,
  Eye,
  FileText,
  Film,
  Image as ImageIcon,
  Trash2,
  Upload,
} from "lucide-react";
import * as React from "react";
import {
  apiFetchJson,
  createBrowserApiFetch,
  getActiveWorkspaceId,
} from "../../../lib/api-client";
import { NotraButton, NotraSpinner } from "../../notra/primitives";

export type { ManualCaptureSlotConfig };

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getSafeCaptureFileUrl(
  fileUrl: string | null | undefined,
  captureId: string,
): string {
  const candidate = (fileUrl ?? "").trim();
  if (candidate.startsWith("/api/captures/")) {
    return candidate;
  }
  return `/api/captures/${encodeURIComponent(captureId)}/file`;
}

async function fetchScopedCaptureBlob(
  url: string,
  workspaceId: string | null | undefined,
  signal?: AbortSignal,
): Promise<Blob> {
  const wrappedFetch = createBrowserApiFetch(
    getActiveWorkspaceId,
    undefined,
    workspaceId !== undefined
      ? { hasWorkspaceOverride: true, workspaceOverride: workspaceId }
      : {},
  );
  const res = await wrappedFetch(url, {
    method: "GET",
    signal,
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch capture file (HTTP ${res.status})`);
  }
  return res.blob();
}

export interface ManualCaptureSlotCardProps {
  projectId: string;
  brandId: string;
  workspaceId?: string | null;
  canWrite?: boolean;
  slot: ManualCaptureSlotConfig;
  captures: ManualCaptureRecord[];
  onChanged: () => Promise<void>;
}

export function ManualCaptureSlotCard({
  projectId,
  brandId,
  workspaceId,
  canWrite = true,
  slot,
  captures,
  onChanged,
}: ManualCaptureSlotCardProps) {
  const scopeKey = `${workspaceId === undefined ? "__active__" : (workspaceId ?? "__null__")}::${projectId}::${brandId}::${slot.section}::${slot.slotKey}`;

  const [title, setTitle] = React.useState("");
  const [notes, setNotes] = React.useState("");
  const [uploading, setUploading] = React.useState(false);
  const [deletingId, setDeletingId] = React.useState<string | null>(null);
  const [downloadingId, setDownloadingId] = React.useState<string | null>(null);
  const [previewPdfId, setPreviewPdfId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [showUploadForm, setShowUploadForm] = React.useState(false);
  const [mediaObjectUrls, setMediaObjectUrls] = React.useState<
    Record<string, string>
  >({});

  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const fileInputId = React.useId();

  // Monotonically incrementing lifetime token invalidated on every scope change AND unmount.
  // Prevents A -> B -> A revisit races and post-unmount state/callback execution.
  const scopeLifetimeRef = React.useRef(0);
  // Incremented on every file/title/notes edit so a completing upload never clears a newer draft.
  const draftRevisionRef = React.useRef(0);
  const mediaObjectUrlsRef = React.useRef<Record<string, string>>({});

  // Reset form state, file input, previews, and in-flight indicators whenever scope changes
  // and invalidate the active lifetime on scope exit and unmount.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional scope reset on scopeKey change
  React.useEffect(() => {
    scopeLifetimeRef.current += 1;
    draftRevisionRef.current += 1;

    setTitle("");
    setNotes("");
    setUploading(false);
    setDeletingId(null);
    setDownloadingId(null);
    setPreviewPdfId(null);
    setError(null);
    setShowUploadForm(false);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }

    return () => {
      scopeLifetimeRef.current += 1;
      draftRevisionRef.current += 1;
    };
  }, [scopeKey]);

  // Fetch workspace-scoped blob URLs for inline previews (images, videos, active PDF preview)
  // and revoke every object URL on capture removal, scope change, or unmount.
  React.useEffect(() => {
    const controller = new AbortController();
    const capturedLifetime = scopeLifetimeRef.current;
    const capturedScope = scopeKey;
    const capturedWorkspaceId = workspaceId;

    const neededTargets = new Map<string, string>();
    for (const cap of captures) {
      const isImage = cap.mimeType.startsWith("image/");
      const isVideo = cap.mimeType.startsWith("video/");
      const isActivePdf =
        cap.mimeType === "application/pdf" && previewPdfId === cap.id;
      if (isImage || isVideo || isActivePdf) {
        const key = `${capturedScope}::${cap.id}`;
        const safeUrl = getSafeCaptureFileUrl(cap.fileUrl, cap.id);
        neededTargets.set(key, `${safeUrl}?inline=1`);
      }
    }

    // Revoke any object URLs no longer needed for this scope/capture list.
    const nextMap: Record<string, string> = {};
    let changed = false;
    for (const [key, url] of Object.entries(mediaObjectUrlsRef.current)) {
      if (neededTargets.has(key)) {
        nextMap[key] = url;
      } else {
        URL.revokeObjectURL(url);
        changed = true;
      }
    }
    if (changed) {
      mediaObjectUrlsRef.current = nextMap;
      setMediaObjectUrls({ ...nextMap });
    }

    for (const [key, inlineUrl] of neededTargets.entries()) {
      if (mediaObjectUrlsRef.current[key]) continue;
      void fetchScopedCaptureBlob(
        inlineUrl,
        capturedWorkspaceId,
        controller.signal,
      )
        .then((blob) => {
          if (
            controller.signal.aborted ||
            scopeLifetimeRef.current !== capturedLifetime
          ) {
            return;
          }
          const objectUrl = URL.createObjectURL(blob);
          const previous = mediaObjectUrlsRef.current[key];
          if (previous) {
            URL.revokeObjectURL(previous);
          }
          mediaObjectUrlsRef.current = {
            ...mediaObjectUrlsRef.current,
            [key]: objectUrl,
          };
          setMediaObjectUrls({ ...mediaObjectUrlsRef.current });
        })
        .catch(() => {
          // Ignore aborts or transient preview errors; download still works on demand.
        });
    }

    return () => {
      controller.abort();
    };
  }, [captures, previewPdfId, scopeKey, workspaceId]);

  // Revoke all remaining object URLs on unmount.
  React.useEffect(() => {
    return () => {
      for (const url of Object.values(mediaObjectUrlsRef.current)) {
        URL.revokeObjectURL(url);
      }
      mediaObjectUrlsRef.current = {};
    };
  }, []);

  async function handleFileUpload(e: React.FormEvent) {
    e.preventDefault();
    if (!canWrite) return;
    const file = fileInputRef.current?.files?.[0];
    if (!file) {
      setError("Choose a file to upload.");
      return;
    }

    const capturedLifetime = scopeLifetimeRef.current;
    const capturedDraftRev = draftRevisionRef.current;
    const capturedProjectId = projectId;
    const capturedBrandId = brandId;
    const capturedWorkspaceId = workspaceId;
    const capturedSection = slot.section;
    const capturedSlotKey = slot.slotKey;

    setUploading(true);
    setError(null);
    try {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("section", capturedSection);
      fd.append("slotKey", capturedSlotKey);
      fd.append("title", title.trim() || file.name);
      fd.append("notes", notes.trim());

      await apiFetchJson<{ capture: ManualCaptureRecord }>(
        `/api/projects/${encodeURIComponent(capturedProjectId)}/brands/${encodeURIComponent(capturedBrandId)}/captures`,
        {
          method: "POST",
          body: fd,
          workspaceId: capturedWorkspaceId,
        },
      );

      if (scopeLifetimeRef.current !== capturedLifetime) {
        return;
      }

      // Only clear and close the form if the user did NOT select a replacement file
      // or edit title/notes while this upload was in flight.
      if (draftRevisionRef.current === capturedDraftRev) {
        setTitle("");
        setNotes("");
        if (fileInputRef.current) fileInputRef.current.value = "";
        setShowUploadForm(false);
      }

      await onChanged();
    } catch (err) {
      if (scopeLifetimeRef.current !== capturedLifetime) {
        return;
      }
      setError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      if (scopeLifetimeRef.current === capturedLifetime) {
        setUploading(false);
      }
    }
  }

  async function handleDelete(captureId: string) {
    if (!canWrite) return;
    const capturedLifetime = scopeLifetimeRef.current;
    const capturedProjectId = projectId;
    const capturedBrandId = brandId;
    const capturedWorkspaceId = workspaceId;

    setDeletingId(captureId);
    setError(null);
    try {
      await apiFetchJson<{ deleted: boolean }>(
        `/api/projects/${encodeURIComponent(capturedProjectId)}/brands/${encodeURIComponent(capturedBrandId)}/captures/${encodeURIComponent(captureId)}`,
        {
          method: "DELETE",
          workspaceId: capturedWorkspaceId,
        },
      );
      if (scopeLifetimeRef.current !== capturedLifetime) {
        return;
      }
      if (previewPdfId === captureId) setPreviewPdfId(null);
      await onChanged();
    } catch (err) {
      if (scopeLifetimeRef.current !== capturedLifetime) {
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to delete capture");
    } finally {
      if (scopeLifetimeRef.current === capturedLifetime) {
        setDeletingId(null);
      }
    }
  }

  async function handleDownload(cap: ManualCaptureRecord) {
    const capturedLifetime = scopeLifetimeRef.current;
    const capturedWorkspaceId = workspaceId;
    const safeFileUrl = getSafeCaptureFileUrl(cap.fileUrl, cap.id);

    setDownloadingId(cap.id);
    setError(null);
    let tempObjectUrl: string | null = null;
    try {
      const blob = await fetchScopedCaptureBlob(
        safeFileUrl,
        capturedWorkspaceId,
      );
      if (scopeLifetimeRef.current !== capturedLifetime) {
        return;
      }
      tempObjectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = tempObjectUrl;
      anchor.download = cap.fileName || cap.title || "capture";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } catch (err) {
      if (scopeLifetimeRef.current !== capturedLifetime) {
        return;
      }
      setError(
        err instanceof Error ? err.message : "Failed to download capture",
      );
    } finally {
      if (tempObjectUrl) {
        URL.revokeObjectURL(tempObjectUrl);
      }
      if (scopeLifetimeRef.current === capturedLifetime) {
        setDownloadingId(null);
      }
    }
  }

  return (
    <div className="flex flex-col justify-between gap-3 rounded-xl border border-border bg-card p-4 shadow-2xs">
      <div className="space-y-1.5">
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-foreground">
                {slot.title}
              </span>
              <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
                {slot.tag}
              </span>
              {captures.length > 0 && (
                <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-800">
                  {captures.length} saved
                </span>
              )}
            </div>
            <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
              {slot.description}
            </p>
          </div>
          {canWrite && (
            <NotraButton
              type="button"
              size="sm"
              variant={showUploadForm ? "secondary" : "primary"}
              onClick={() => {
                setShowUploadForm((v) => !v);
                setError(null);
              }}
            >
              <Upload className="size-3" />
              {showUploadForm ? "Close" : "Upload"}
            </NotraButton>
          )}
        </div>

        {error && (
          <div className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-800">
            {error}
          </div>
        )}

        {canWrite && showUploadForm && (
          <form
            key={scopeKey}
            onSubmit={handleFileUpload}
            className="mt-2 space-y-2.5 rounded-lg border border-indigo-200 bg-indigo-50/30 p-3"
          >
            <div className="space-y-1">
              <label
                htmlFor={fileInputId}
                className="block text-[11px] font-medium text-foreground"
              >
                File (max 20 MB · PNG, JPG, WEBP, PDF, MP4, WEBM, TXT, MD)
              </label>
              <input
                id={fileInputId}
                ref={fileInputRef}
                type="file"
                onChange={() => {
                  draftRevisionRef.current += 1;
                }}
                accept={
                  slot.accept ||
                  ".png,.jpg,.jpeg,.webp,.pdf,.mp4,.webm,.txt,.md"
                }
                className="block w-full cursor-pointer text-[11px] text-foreground file:mr-2 file:rounded-md file:border file:border-border file:bg-card file:px-2.5 file:py-1 file:text-[11px] file:font-medium hover:file:bg-muted"
              />
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <input
                value={title}
                onChange={(e) => {
                  draftRevisionRef.current += 1;
                  setTitle(e.target.value);
                }}
                placeholder="Title (optional, defaults to filename)"
                className="rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
              <input
                value={notes}
                onChange={(e) => {
                  draftRevisionRef.current += 1;
                  setNotes(e.target.value);
                }}
                placeholder="Context notes (e.g. Q4 2026 tariff PDF)"
                className="rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
            </div>

            <div className="flex justify-end gap-2">
              <NotraButton
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setShowUploadForm(false)}
              >
                Cancel
              </NotraButton>
              <NotraButton
                type="submit"
                size="sm"
                variant="primary"
                disabled={uploading}
              >
                {uploading ? <NotraSpinner /> : <Upload className="size-3" />}
                {uploading ? "Uploading..." : "Save Capture"}
              </NotraButton>
            </div>
          </form>
        )}

        {captures.length > 0 && (
          <div className="space-y-2 pt-2">
            {captures.map((cap) => {
              const isImage = cap.mimeType.startsWith("image/");
              const isPdf = cap.mimeType === "application/pdf";
              const isVideo = cap.mimeType.startsWith("video/");
              const blobUrl = mediaObjectUrls[`${scopeKey}::${cap.id}`];

              return (
                <div
                  key={cap.id}
                  className="space-y-2 rounded-lg border border-border bg-background p-2.5"
                >
                  <div className="flex items-start gap-2.5">
                    {isImage && blobUrl ? (
                      <a
                        href={blobUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="shrink-0 overflow-hidden rounded-md border border-border bg-muted/30"
                      >
                        <img
                          src={blobUrl}
                          alt={cap.title}
                          className="h-14 w-20 object-cover"
                        />
                      </a>
                    ) : (
                      <div className="flex size-10 shrink-0 items-center justify-center rounded-md border border-border bg-muted/40 text-muted-foreground">
                        {isPdf ? (
                          <FileText className="size-4 text-rose-600" />
                        ) : isVideo ? (
                          <Film className="size-4 text-indigo-600" />
                        ) : (
                          <ImageIcon className="size-4" />
                        )}
                      </div>
                    )}

                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="truncate text-xs font-medium text-foreground">
                        {cap.title}
                      </div>
                      <div className="truncate text-[10px] text-muted-foreground">
                        {cap.fileName} · {formatBytes(cap.sizeBytes)} ·{" "}
                        {formatRelativeTime(cap.createdAt)}
                      </div>
                      {cap.notes && (
                        <p className="text-[11px] leading-snug text-muted-foreground">
                          {cap.notes}
                        </p>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {isPdf && (
                        <NotraButton
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            setPreviewPdfId((prev) =>
                              prev === cap.id ? null : cap.id,
                            )
                          }
                        >
                          <Eye className="size-3" />
                          {previewPdfId === cap.id ? "Hide" : "Preview"}
                        </NotraButton>
                      )}
                      <button
                        type="button"
                        disabled={downloadingId === cap.id}
                        onClick={() => void handleDownload(cap)}
                        aria-label={`Download capture ${cap.title}`}
                        title="Download file"
                        className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-border bg-card px-2 text-[11px] font-medium text-foreground hover:bg-muted disabled:opacity-50"
                      >
                        {downloadingId === cap.id ? (
                          <NotraSpinner className="size-3" />
                        ) : (
                          <Download className="size-3" />
                        )}
                      </button>
                      {canWrite && (
                        <button
                          type="button"
                          disabled={deletingId === cap.id}
                          onClick={() => void handleDelete(cap.id)}
                          aria-label={`Delete capture ${cap.title}`}
                          title="Delete capture"
                          className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-rose-50 hover:text-rose-700 disabled:opacity-50"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  {isVideo && blobUrl && (
                    // biome-ignore lint/a11y/useMediaCaption: user-uploaded manual capture video without captions
                    <video
                      src={blobUrl}
                      controls
                      preload="metadata"
                      className="max-h-48 w-full rounded-md border border-border bg-black"
                    />
                  )}

                  {isPdf && previewPdfId === cap.id && blobUrl && (
                    <div className="overflow-hidden rounded-md border border-border bg-muted/20">
                      <iframe
                        src={blobUrl}
                        title={cap.title}
                        className="h-72 w-full bg-white"
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
