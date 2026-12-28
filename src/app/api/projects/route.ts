import { NextResponse } from "next/server";
import { z } from "zod";
import {
  createProject,
  listProjects,
  loadAvailablePresets,
} from "@/lib/projects/service";

const createProjectSchema = z.object({
  presetId: z.string().optional(),
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(400).optional(),
  country: z.string().min(2).max(4).optional(),
  folderId: z.string().nullable().optional(),
  brands: z
    .array(
      z.object({
        domain: z.string().min(3),
        name: z.string().optional(),
        aliases: z.array(z.string()).optional(),
        entryUrl: z.string().max(500).nullable().optional(),
        hintedOfferPaths: z.array(z.string()).optional(),
      })
    )
    .min(1)
    .max(6)
    .optional(),
});

export async function GET() {
  const projects = await listProjects();
  return NextResponse.json({ projects });
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const parsed = createProjectSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid project payload", details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const data = parsed.data;
    if (data.presetId) {
      const presets = loadAvailablePresets();
      const preset = presets.find((p) => p.id === data.presetId);
      if (!preset) {
        return NextResponse.json(
          { error: `Preset not found: ${data.presetId}` },
          { status: 404 }
        );
      }
      const created = await createProject({
        name: data.name || preset.label,
        description: data.description || preset.description,
        country: data.country || preset.country,
        presetId: preset.id,
        folderId: data.folderId ?? null,
        brands: preset.brands,
      });
      return NextResponse.json(created, { status: 201 });
    }

    if (!data.brands || data.brands.length === 0) {
      return NextResponse.json(
        { error: "Provide 1-6 competitor domains or a presetId." },
        { status: 400 }
      );
    }

    const created = await createProject({
      name: data.name || `Benchmark (${data.brands.map((b) => b.domain).join(", ")})`,
      description: data.description || "",
      country: data.country || "FR",
      folderId: data.folderId ?? null,
      brands: data.brands,
    });
    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to create project" },
      { status: 400 }
    );
  }
}
