"use client";

import * as React from "react";
import {
  Download,
  Eye,
  FileText,
  Film,
  Image as ImageIcon,
  Trash2,
  Upload,
} from "lucide-react";
import { NotraButton, NotraSpinner } from "@/components/notra/primitives";
import type { ManualCaptureRecord } from "@/lib/workspace/captures-service";
import { formatRelativeTime } from "@/lib/utils";

export interface ManualCaptureSlotConfig {
  section: string;
  slotKey: string;
  title: string;
  description: string;
  tag: string;
  accept?: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function ManualCaptureSlotCard({
  projectId,
  brandId,
  slot,
  captures,
  onChanged,
}: {
  projectId: string;
  brandId: string;
  slot: ManualCaptureSlotConfig;
  captures: ManualCaptureRecord[];
  onChanged: () => Promise<void>;
}) {
  const [title, setTitle] = React.useState("");
  const [notes, setNotes] = React.useState("");
  const [uploading, setUploading] = React.useState(false);
  const [deletingId, setDeletingId] = React.useState<string | null>(null);
  const [previewPdfId, setPreviewPdfId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [showUploadForm, setShowUploadForm] = React.useState(false);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);

  async function handleFileUpload(e: React.FormEvent) {
    e.preventDefault();
    const file = fileInputRef.current?.files?.[0];
    if (!file) {
      setError("Choose a file to upload.");
      return;
    }

    setUploading(true);
    setError(null);
    try {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("section", slot.section);
      fd.append("slotKey", slot.slotKey);
      fd.append("title", title.trim() || file.name);
      fd.append("notes", notes.trim());

      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brandId)}/captures`,
        {
          method: "POST",
          body: fd,
        }
      );
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || "Upload failed");
      }

      setTitle("");
      setNotes("");
      if (fileInputRef.current) fileInputRef.current.value = "";
      setShowUploadForm(false);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setUploading(false);
    }
  }

  async function handleDelete(captureId: string) {
    setDeletingId(captureId);
    setError(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brandId)}/captures?captureId=${encodeURIComponent(captureId)}`,
        { method: "DELETE" }
      );
      if (res.ok) {
        if (previewPdfId === captureId) setPreviewPdfId(null);
        await onChanged();
      }
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <div className="rounded-xl border border-border bg-card p-4 flex flex-col justify-between gap-3 shadow-2xs">
      <div className="space-y-1.5">
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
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
            <p className="text-[11px] text-muted-foreground leading-relaxed mt-0.5">
              {slot.description}
            </p>
          </div>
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
        </div>

        {error && (
          <div className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-800">
            {error}
          </div>
        )}

        {showUploadForm && (
          <form
            onSubmit={handleFileUpload}
            className="rounded-lg border border-indigo-200 bg-indigo-50/30 p-3 space-y-2.5 mt-2"
          >
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-foreground block">
                File (max 20 MB · PNG, JPG, WEBP, PDF, MP4, WEBM, TXT, MD)
              </label>
              <input
                ref={fileInputRef}
                type="file"
                accept={
                  slot.accept ||
                  ".png,.jpg,.jpeg,.webp,.pdf,.mp4,.webm,.txt,.md"
                }
                className="block w-full text-[11px] text-foreground file:mr-2 file:rounded-md file:border file:border-border file:bg-card file:px-2.5 file:py-1 file:text-[11px] file:font-medium hover:file:bg-muted cursor-pointer"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Title (optional, defaults to filename)"
                className="rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
              <input
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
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

        {/* Saved Captures List */}
        {captures.length > 0 && (
          <div className="space-y-2 pt-2">
            {captures.map((cap) => {
              const isImage = cap.mimeType.startsWith("image/");
              const isPdf = cap.mimeType === "application/pdf";
              const isVideo = cap.mimeType.startsWith("video/");
              const inlineUrl = `${cap.fileUrl}?inline=1`;

              return (
                <div
                  key={cap.id}
                  className="rounded-lg border border-border bg-background p-2.5 space-y-2"
                >
                  <div className="flex items-start gap-2.5">
                    {isImage ? (
                      <a
                        href={inlineUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="shrink-0 overflow-hidden rounded-md border border-border bg-muted/30"
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={inlineUrl}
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
                      <div className="text-xs font-medium text-foreground truncate">
                        {cap.title}
                      </div>
                      <div className="text-[10px] text-muted-foreground truncate">
                        {cap.fileName} · {formatBytes(cap.sizeBytes)} ·{" "}
                        {formatRelativeTime(cap.createdAt)}
                      </div>
                      {cap.notes && (
                        <p className="text-[11px] text-muted-foreground leading-snug">
                          {cap.notes}
                        </p>
                      )}
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {isPdf && (
                        <NotraButton
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            setPreviewPdfId((prev) =>
                              prev === cap.id ? null : cap.id
                            )
                          }
                        >
                          <Eye className="size-3" />
                          {previewPdfId === cap.id ? "Hide" : "Preview"}
                        </NotraButton>
                      )}
                      <a
                        href={cap.fileUrl}
                        className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-card px-2 text-[11px] font-medium text-foreground hover:bg-muted"
                        title="Download file"
                      >
                        <Download className="size-3" />
                      </a>
                      <button
                        type="button"
                        disabled={deletingId === cap.id}
                        onClick={() => void handleDelete(cap.id)}
                        title="Delete capture"
                        className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-rose-50 hover:text-rose-700 cursor-pointer"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                  </div>

                  {isVideo && (
                    <video
                      src={inlineUrl}
                      controls
                      preload="metadata"
                      className="w-full max-h-48 rounded-md border border-border bg-black"
                    />
                  )}

                  {isPdf && previewPdfId === cap.id && (
                    <div className="rounded-md overflow-hidden border border-border bg-muted/20">
                      <iframe
                        src={inlineUrl}
                        title={cap.title}
                        className="w-full h-72 bg-white"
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
