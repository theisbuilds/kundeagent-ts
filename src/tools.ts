// Tool definitions sent to the model. The data tools take no customer number on
// purpose: the customer comes from the conversation state (see src/session.ts).
// strict: true makes the API guarantee that inputs match the schema.
import type Anthropic from "@anthropic-ai/sdk";
import type { Settings } from "./config.js";

const noInput: Anthropic.Tool.InputSchema = {
  type: "object",
  properties: {},
  required: [],
  additionalProperties: false,
};

export function toolDefinitions(settings: Settings): Anthropic.Tool[] {
  const { min, max } = settings.paymentPlanMonths;
  return [
    {
      name: "identify_customer",
      description:
        "Identify the customer from the customer number and postal code they gave. Must succeed before any other customer data can be read. Returns only whether the two match.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          customer_number: { type: "string", description: "The customer number as the customer wrote it." },
          postal_code: { type: "string", description: "Four digit Danish postal code as the customer wrote it." },
        },
        required: ["customer_number", "postal_code"],
        additionalProperties: false,
      },
    },
    {
      name: "get_invoices",
      description:
        "Read the identified customer's invoices: period, consumption in kWh, amount in DKK, due date and whether it is paid. An empty list means there are no invoices yet.",
      strict: true,
      input_schema: noInput,
    },
    {
      name: "get_meter_readings",
      description:
        "Read the identified customer's monthly meter readings (period and consumption in kWh). A month that is not in the list has no reading.",
      strict: true,
      input_schema: noInput,
    },
    {
      name: "propose_payment_plan",
      description: `Propose a payment plan of ${min} to ${max} months for one unpaid invoice of the identified customer. Creates a proposal only. A staff member approves or rejects it later.`,
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          invoice_id: { type: "string", description: "The invoice id, for example F-2026-1101." },
          months: { type: "integer", description: `Number of monthly payments, ${min} to ${max}.` },
        },
        required: ["invoice_id", "months"],
        additionalProperties: false,
      },
    },
    {
      name: "hand_off_to_human",
      description:
        "Hand the conversation to a staff member, who receives the whole conversation and what was tried. Use it when the customer asks for a person or when you cannot help with a company matter.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          reason: { type: "string", enum: ["customer_requested", "cannot_help"] },
          customer_intent: {
            type: "string",
            description: "One or two sentences in Danish: what the customer wants, for the colleague who takes over.",
          },
        },
        required: ["reason", "customer_intent"],
        additionalProperties: false,
      },
    },
  ];
}
