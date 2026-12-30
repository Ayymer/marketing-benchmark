import { NextResponse } from "next/server";
import { readDecryptedConnectorSecret, TREG_SECRET_KEY } from "@/lib/vault/store";
import { getProjectFeed } from "@/lib/workspace/feed-service";
import { FeedValidationError } from "@/lib/workspace/feed-types";

async function getOptionalActiveSecretsForScrubbing(): Promise<string[]> {
  try {
    const treg = await readDecryptedConnectorSecret(TREG_SECRET_KEY);
    return treg?.plaintext ? [treg.plaintext] : [];
  } catch {
    // Never block feed reads if vault master key is unconfigured
    return [];
  }
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const { searchParams } = new URL(request.url);

  const brandId = searchParams.get("brandId");
  const category = searchParams.get("category");
  const since = searchParams.get("since");
  const limit = searchParams.get("limit");

  try {
    const secretsToScrub = await getOptionalActiveSecretsForScrubbing();
    const feed = await getProjectFeed(
      id,
      {
        brandId,
        category,
        since,
        limit,
      },
      { secretsToScrub }
    );

    if (!feed) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    return NextResponse.json(feed, {
      status: 200,
      headers: {
        "cache-control": "no-store",
      },
    });
  } catch (err) {
    if (err instanceof FeedValidationError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.httpStatus }
      );
    }
    throw err;
  }
}
