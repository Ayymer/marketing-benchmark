import { NextResponse } from "next/server";
import { searchMetaPageIdsViaTreg } from "@/lib/treg/find-page-id";
import { TregPolicyError } from "@/lib/treg/pricing";
import { VaultUnavailableError } from "@/lib/vault/key-provider";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const q = (searchParams.get("q") || "").trim();

  if (q.length < 2 || q.length > 120) {
    return NextResponse.json(
      { error: "Query parameter `q` must be between 2 and 120 characters." },
      { status: 400 }
    );
  }

  try {
    const result = await searchMetaPageIdsViaTreg(q);
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof VaultUnavailableError) {
      return NextResponse.json(
        { error: err.message, code: "VAULT_UNAVAILABLE" },
        { status: 503 }
      );
    }
    if (err instanceof TregPolicyError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to search Meta Page IDs" },
      { status: 502 }
    );
  }
}
