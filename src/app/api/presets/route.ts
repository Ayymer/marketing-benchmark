import { NextResponse } from "next/server";
import { loadAvailablePresets } from "@/lib/projects/service";

export async function GET() {
  const presets = loadAvailablePresets();
  return NextResponse.json({ presets });
}
