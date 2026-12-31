import { sanitizeHttpUrl } from "@perca/core/shared";
import { Sparkles } from "lucide-react";
import type * as React from "react";

export function SafeExternalLink({
  href,
  className,
  children,
}: {
  href: string | null | undefined;
  className?: string;
  children: React.ReactNode;
}) {
  const safeHref = sanitizeHttpUrl(href);
  if (!safeHref) {
    return <span className={className}>{children}</span>;
  }
  return (
    <a href={safeHref} target="_blank" rel="noreferrer" className={className}>
      {children}
    </a>
  );
}

export function PlannedFeatureCard({
  version,
  title,
  description,
  items,
}: {
  version: string;
  title: string;
  description: string;
  items: Array<{ title: string; detail: string }>;
}) {
  return (
    <div className="space-y-4 rounded-xl border border-dashed border-border bg-muted/20 p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="max-w-2xl space-y-1">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1 rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700">
              <Sparkles className="size-2.5" />
              Planned for {version}
            </span>
            <h4 className="text-sm font-semibold text-foreground">{title}</h4>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {description}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        {items.map((item) => (
          <div
            key={item.title}
            className="space-y-1 rounded-lg border border-border/80 bg-card/80 p-3.5"
          >
            <div className="text-xs font-semibold text-foreground">
              {item.title}
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {item.detail}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}
