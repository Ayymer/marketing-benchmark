import { NextResponse } from "next/server";
import { z } from "zod";
import { VaultUnavailableError } from "@/lib/vault/key-provider";
import {
  getVaultStatus,
  removeConnectorSecret,
  saveConnectorSecret,
  TREG_PROVIDER,
  TREG_SECRET_KEY,
} from "@/lib/vault/store";

const saveSecretSchema = z.object({
  secretKey: z.string().default(TREG_SECRET_KEY),
  provider: z.string().default(TREG_PROVIDER),
  token: z.string().min(8, "Token must be at least 8 characters"),
});

export async function GET() {
  const status = await getVaultStatus();
  return NextResponse.json(status);
}

export async function PUT(request: Request) {
  try {
    const body = await request.json();
    const parsed = saveSecretSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid token payload", details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    if (parsed.data.secretKey !== TREG_SECRET_KEY) {
      return NextResponse.json(
        { error: `Unsupported secret key "${parsed.data.secretKey}" in v0.` },
        { status: 400 }
      );
    }

    const summary = await saveConnectorSecret({
      secretKey: parsed.data.secretKey,
      provider: TREG_PROVIDER,
      token: parsed.data.token,
    });
    // Strictly return safe metadata ONLY — never plaintext
    return NextResponse.json({ secret: summary });
  } catch (err) {
    if (err instanceof VaultUnavailableError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: 503 }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to save secret" },
      { status: 400 }
    );
  }
}

export async function DELETE(request: Request) {
  const { searchParams } = new URL(request.url);
  const secretKey = searchParams.get("secretKey") || TREG_SECRET_KEY;
  const result = await removeConnectorSecret(secretKey);
  return NextResponse.json(result);
}
