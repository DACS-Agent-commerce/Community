import { NextRequest } from "next/server";
import { listingSummarySchema } from "@/src/catalog/contracts";
import { catalogJson } from "@/src/catalog/http";

export async function GET(req: NextRequest) {
  return catalogJson(req, listingSummarySchema, {
    rawDocument: true,
    cacheControl: "public, max-age=300, must-revalidate",
  });
}
