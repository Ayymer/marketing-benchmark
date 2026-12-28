"use client";

import * as React from "react";
import { Globe, Mail, ShieldCheck } from "lucide-react";
import { NotraStatusBadge } from "@/components/notra/primitives";
import type { BrandInput, ObservationRecord } from "@/lib/types";
import { getStatusDisplay } from "@/lib/ui/labels";
import { asCommsMarTech } from "./adapters";
import { PlannedFeatureCard } from "./shared";

export function BrandSecurityTab({
  brand,
  trustObs,
  devMode,
}: {
  brand: BrandInput;
  trustObs?: ObservationRecord;
  devMode: boolean;
}) {
  const trustVal = asCommsMarTech(trustObs);

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-border bg-card p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              Website &amp; Email Trust Status
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Public trust signals observed from {brand.name}&apos;s domain configuration and website access posture.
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
            Refresh data to check {brand.name}&apos;s email authentication and public website posture.
          </p>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
            <div className="rounded-xl border border-border bg-background p-4 space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-foreground inline-flex items-center gap-1.5">
                  <Mail className="size-3.5 text-indigo-600" />
                  Email Authentication
                </span>
                <NotraStatusBadge
                  status={
                    trustVal.dns.spfPresent && trustVal.dns.dmarcPresent ? "ok" : "partial"
                  }
                  label={
                    trustVal.dns.spfPresent && trustVal.dns.dmarcPresent
                      ? "Protected"
                      : "Partial"
                  }
                />
              </div>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {trustVal.dns.dmarcPolicy === "reject"
                  ? "Strict anti-spoofing email protection is enforced for customer emails."
                  : trustVal.dns.dmarcPolicy === "quarantine"
                    ? "Suspicious lookalike emails are flagged and quarantined."
                    : trustVal.dns.dmarcPresent
                      ? "Email domain monitoring is enabled."
                      : "Public anti-spoofing policy was not detected."}
              </p>
            </div>

            <div className="rounded-xl border border-border bg-background p-4 space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-foreground inline-flex items-center gap-1.5">
                  <ShieldCheck className="size-3.5 text-emerald-600" />
                  Website Access Posture
                </span>
                <NotraStatusBadge
                  status={trustVal.robotsTxt.reachable ? "ok" : "partial"}
                  label={trustVal.robotsTxt.reachable ? "Public" : "Protected"}
                />
              </div>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {trustVal.robotsTxt.reachable
                  ? "Public site crawling policy and sitemap are accessible."
                  : "Automated traffic protection limits public page checks."}
              </p>
            </div>

            <div className="rounded-xl border border-border bg-background p-4 space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-foreground inline-flex items-center gap-1.5">
                  <Globe className="size-3.5 text-sky-600" />
                  AI Crawler Rules
                </span>
                <span className="text-[11px] font-medium text-muted-foreground">
                  {trustVal.robotsTxt.aiBotsMentioned.length > 0
                    ? `${trustVal.robotsTxt.aiBotsMentioned.length} named`
                    : "Standard"}
                </span>
              </div>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {trustVal.robotsTxt.aiBotsMentioned.length > 0
                  ? `Explicitly lists rules for ${trustVal.robotsTxt.aiBotsMentioned.slice(0, 3).join(", ")}.`
                  : "No specific AI crawler rules listed in the public crawler policy."}
              </p>
            </div>
          </div>
        )}
      </div>

      <PlannedFeatureCard
        version="v0.6"
        title="Outages, Regulatory Actions & Crisis Monitoring"
        description={`Automated public trust and incident feed for ${brand.name}, combining verified public sources without intrusive probing.`}
        items={[
          {
            title: "Service Outages & Status",
            detail:
              "Track public status page incidents, downtime alerts, and major app availability disruptions.",
          },
          {
            title: "Regulatory Sanctions",
            detail:
              "Surface public decisions and warnings from CNIL, ACPR, AMF, and consumer protection authorities.",
          },
          {
            title: "Crisis Press & Complaint Spikes",
            detail:
              "Highlight sudden spikes in public customer complaints, security advisories, and crisis coverage.",
          },
        ]}
      />
    </div>
  );
}
