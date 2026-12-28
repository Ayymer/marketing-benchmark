import { NextResponse } from "next/server";
import { z } from "zod";
import { createFolder, listFolders } from "@/lib/projects/service";

const createFolderSchema = z.object({
  name: z.string().min(1).max(80),
});

export async function GET() {
  const folders = await listFolders();
  return NextResponse.json({ folders });
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const parsed = createFolderSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Please provide a folder name (1–80 characters)." },
        { status: 400 }
      );
    }
    const folder = await createFolder({ name: parsed.data.name });
    return NextResponse.json({ folder }, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to create folder" },
      { status: 400 }
    );
  }
}
