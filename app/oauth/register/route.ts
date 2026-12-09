import { corsPreflight } from "@/lib/oauth/http";
import { handleRegister } from "@/lib/oauth/handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = handleRegister;

export function OPTIONS(): Response {
  return corsPreflight("POST, OPTIONS");
}
