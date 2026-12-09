import { corsPreflight } from "@/lib/oauth/http";
import { handleToken } from "@/lib/oauth/handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = handleToken;

export function OPTIONS(): Response {
  return corsPreflight("POST, OPTIONS");
}
