import { NextRequest, NextResponse } from "next/server";
import { authorizeAdmin } from "@/lib/auth";
import { dashboardData } from "@/lib/dashboard";

export async function GET(request: NextRequest) {
  const admin = await authorizeAdmin(request);
  if (!admin) {
    return NextResponse.json({ message: "Access denied: Admins only" }, { status: 403 });
  }

  return NextResponse.json(await dashboardData());
}
