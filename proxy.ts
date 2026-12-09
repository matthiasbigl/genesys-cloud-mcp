import { NextResponse, type NextRequest } from "next/server";
import { guardHost } from "@/lib/host-guard";

export function proxy(request: NextRequest): Response {
  return guardHost(request) ?? NextResponse.next();
}
