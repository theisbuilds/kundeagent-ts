// Typed client for the customer system: API key header, one retry on 5xx,
// and errors turned into one CrmError type the agent can reason about.
import type { CrmHandler, Customer, Invoice, MeterReading, PaymentPlan } from "./api.js";

export class CrmError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`CRM ${status}: ${code}`);
    this.name = "CrmError";
  }
}

export class CrmClient {
  constructor(
    private readonly handler: CrmHandler,
    private readonly apiKey: string,
    private readonly retryDelayMs = 200,
  ) {}

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const init: RequestInit = {
        method,
        headers: { "x-api-key": this.apiKey, "content-type": "application/json" },
      };
      if (body !== undefined) init.body = JSON.stringify(body);
      const response = await this.handler(new Request(`http://crm.internal/v1${path}`, init));
      if (response.ok) return (await response.json()) as T;
      if (response.status >= 500 && attempt === 1) {
        await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
        continue;
      }
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      throw new CrmError(response.status, payload.error ?? "unknown_error");
    }
  }

  getCustomer(customerNumber: string): Promise<Customer> {
    return this.call("GET", `/customers/${encodeURIComponent(customerNumber)}`);
  }

  async getInvoices(customerNumber: string): Promise<Invoice[]> {
    const result = await this.call<{ invoices: Invoice[] }>("GET", `/customers/${customerNumber}/invoices`);
    return result.invoices;
  }

  async getMeterReadings(customerNumber: string): Promise<MeterReading[]> {
    const result = await this.call<{ readings: MeterReading[] }>(
      "GET",
      `/customers/${customerNumber}/meter-readings`,
    );
    return result.readings;
  }

  proposePaymentPlan(customerNumber: string, invoiceId: string, months: number): Promise<PaymentPlan> {
    return this.call("POST", `/customers/${customerNumber}/payment-plans`, { invoiceId, months });
  }

  /** Staff only. The agent's key gets a 403 here. */
  approvePaymentPlan(planId: string, approvedBy: string): Promise<PaymentPlan> {
    return this.call("POST", `/payment-plans/${encodeURIComponent(planId)}/approve`, { approvedBy });
  }

  /** Staff only. */
  async listPaymentPlans(): Promise<PaymentPlan[]> {
    const result = await this.call<{ plans: PaymentPlan[] }>("GET", "/payment-plans");
    return result.plans;
  }
}
