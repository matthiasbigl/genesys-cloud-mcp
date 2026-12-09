import { homePage } from "@/lib/ui/home";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function GET(): Response {
  return homePage();
}
