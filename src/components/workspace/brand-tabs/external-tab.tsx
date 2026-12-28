"use client";

import * as React from "react";
import type { BrandInput } from "@/lib/types";
import { PlannedFeatureCard } from "./shared";

export function BrandExternalTab({ brand }: { brand: BrandInput }) {
  return (
    <PlannedFeatureCard
      version="v0.6"
      title="External Communication & Mentions"
      description={`Track how ${brand.name} appears across independent media, comparison sites, and partner ecosystems outside its own website.`}
      items={[
        {
          title: "Press & Media Mentions",
          detail:
            "Monitor product launches, executive interviews, and major press coverage across financial and general media.",
        },
        {
          title: "Comparison Site Positioning",
          detail:
            "Track visibility, featured offers, and editorial rankings on comparison sites such as MoneyVox, Selectra, and Panorabanques.",
        },
        {
          title: "Sponsored & Affiliate Placements",
          detail:
            "Spot disclosure markers, affiliate tracking parameters, and creator sponsorship mentions.",
        },
      ]}
    />
  );
}
