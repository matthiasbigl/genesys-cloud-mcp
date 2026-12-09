import { handleEnterGet, handleEnterPost } from "@/lib/secrets/page";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  return handleEnterGet(req);
}

export async function POST(req: Request): Promise<Response> {
  return handleEnterPost(req);
}
