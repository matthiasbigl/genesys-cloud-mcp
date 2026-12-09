import { config } from "@/lib/config";
import { corsPreflight, internalError } from "@/lib/oauth/http";
import { protectedResourceMetadata } from "@/lib/oauth/metadata";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function GET(): Response {
  try {
    return protectedResourceMetadata(config());
  } catch {
    return internalError();
  }
}

export function OPTIONS(): Response {
  return corsPreflight("GET, OPTIONS");
}
