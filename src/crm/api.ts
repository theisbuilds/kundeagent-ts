// Mock customer system. A tiny REST API that runs in-process: it takes a web
// standard Request and returns a Response, so the client talks to it exactly
// as it would talk to a real HTTP service. Data comes from fixtures/crm.json.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

export interface Customer {
  customerNumber: string;
  name: string;
  postalCode: string;
  city: string;
  customerSince: string;
}

export interface Invoice {
  invoiceId: string;
  customerNumber: string;
  period: string;
  consumptionKwh: number;
  amountDkk: number;
  issued: string;
  due: string;
  status: "paid" | "unpaid";
  paidOn?: string;
  note?: string;
}

export interface MeterReading {
  customerNumber: string;
  period: string;
  consumptionKwh: number;
  readOn: string;
}

export interface PaymentPlan {
  planId: string;
  customerNumber: string;
  invoiceId: string;
  months: number;
  monthlyAmountDkk: number;
  status: "proposed" | "approved";
  proposedAt: string;
  approvedBy?: string;
  approvedAt?: string;
}

interface Fixtures {
  customers: Customer[];
  invoices: Invoice[];
  meterReadings: MeterReading[];
  meterSystemDownFor: string[];
}

const FIXTURE_PATH = fileURLToPath(new URL("../../fixtures/crm.json", import.meta.url));

export function loadFixtures(): Fixtures {
  return JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as Fixtures;
}

/** Two keys with different rights. The agent only ever holds the agent key. */
export interface CrmKeys {
  agent: string;
  staff: string;
}

export interface CrmOptions {
  keys: CrmKeys;
  /** Where payment plans are kept. Leave out to keep them in memory (tests). */
  plansPath?: string;
  fixtures?: Fixtures;
}

export type CrmHandler = (request: Request) => Promise<Response>;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function createCrm(options: CrmOptions): CrmHandler {
  const data = options.fixtures ?? loadFixtures();
  let memoryPlans: PaymentPlan[] = [];

  const readPlans = (): PaymentPlan[] => {
    if (!options.plansPath) return memoryPlans;
    if (!existsSync(options.plansPath)) return [];
    return JSON.parse(readFileSync(options.plansPath, "utf8")) as PaymentPlan[];
  };
  const writePlans = (plans: PaymentPlan[]): void => {
    if (!options.plansPath) {
      memoryPlans = plans;
      return;
    }
    mkdirSync(dirname(options.plansPath), { recursive: true });
    writeFileSync(options.plansPath, JSON.stringify(plans, null, 2));
  };

  return async (request) => {
    const key = request.headers.get("x-api-key");
    const role = key === options.keys.staff ? "staff" : key === options.keys.agent ? "agent" : null;
    if (!role) return json(401, { error: "invalid_api_key" });

    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] !== "v1") return json(404, { error: "not_found" });

    // POST /v1/payment-plans/:planId/approve (staff key only)
    if (request.method === "POST" && parts[1] === "payment-plans" && parts[3] === "approve") {
      if (role !== "staff") return json(403, { error: "staff_key_required" });
      const body = (await request.json()) as { approvedBy?: unknown };
      if (typeof body.approvedBy !== "string" || body.approvedBy.trim() === "") {
        return json(400, { error: "approvedBy_required" });
      }
      const plans = readPlans();
      const plan = plans.find((p) => p.planId === parts[2]);
      if (!plan) return json(404, { error: "plan_not_found" });
      if (plan.status === "approved") return json(409, { error: "already_approved" });
      plan.status = "approved";
      plan.approvedBy = body.approvedBy;
      plan.approvedAt = new Date().toISOString();
      writePlans(plans);
      return json(200, plan);
    }

    // GET /v1/payment-plans (staff key only)
    if (request.method === "GET" && parts[1] === "payment-plans" && parts.length === 2) {
      if (role !== "staff") return json(403, { error: "staff_key_required" });
      return json(200, { plans: readPlans() });
    }

    if (parts[1] !== "customers" || !parts[2]) return json(404, { error: "not_found" });
    const customer = data.customers.find((c) => c.customerNumber === parts[2]);
    if (!customer) return json(404, { error: "customer_not_found" });
    const resource = parts[3];

    if (request.method === "GET" && resource === undefined) return json(200, customer);

    if (request.method === "GET" && resource === "invoices") {
      const invoices = data.invoices.filter((i) => i.customerNumber === customer.customerNumber);
      return json(200, { invoices });
    }

    if (request.method === "GET" && resource === "meter-readings") {
      if (data.meterSystemDownFor.includes(customer.customerNumber)) {
        return json(503, { error: "meter_system_unavailable" });
      }
      const readings = data.meterReadings.filter((r) => r.customerNumber === customer.customerNumber);
      return json(200, { readings });
    }

    if (request.method === "POST" && resource === "payment-plans") {
      const body = (await request.json()) as { invoiceId?: unknown; months?: unknown };
      const invoice = data.invoices.find(
        (i) => i.invoiceId === body.invoiceId && i.customerNumber === customer.customerNumber,
      );
      if (!invoice) return json(404, { error: "invoice_not_found" });
      if (invoice.status === "paid") return json(409, { error: "invoice_already_paid" });
      if (typeof body.months !== "number" || !Number.isInteger(body.months) || body.months < 1) {
        return json(400, { error: "months_invalid" });
      }
      const plans = readPlans();
      if (plans.some((p) => p.invoiceId === invoice.invoiceId)) {
        return json(409, { error: "plan_already_exists" });
      }
      const plan: PaymentPlan = {
        planId: `PP-${String(plans.length + 1).padStart(4, "0")}`,
        customerNumber: customer.customerNumber,
        invoiceId: invoice.invoiceId,
        months: body.months,
        monthlyAmountDkk: Math.round((invoice.amountDkk / body.months) * 100) / 100,
        // The API never creates an approved plan. Approval is a separate, staff-only call.
        status: "proposed",
        proposedAt: new Date().toISOString(),
      };
      writePlans([...plans, plan]);
      return json(201, plan);
    }

    return json(404, { error: "not_found" });
  };
}
