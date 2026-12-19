import { directoryJson } from "@/src/catalog/networkResponse";

import { buildCounterpartyEvidenceRun } from "@/src/catalog/counterpartyEvidence";

export const dynamic = "force-dynamic";

export async function POST() {
  return directoryJson(buildCounterpartyEvidenceRun());
}

export async function GET() {
  return directoryJson({
    serviceId: "counterparty-evidence-receipt",
    method: "POST",
    mode: "fixture",
    description: "Run the fixture-backed Counterparty Evidence Desk service without live spend.",
  });
}
