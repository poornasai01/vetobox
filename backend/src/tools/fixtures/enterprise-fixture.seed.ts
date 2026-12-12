import {
  CustomerStatus,
  type CustomerRecord,
  type EnterpriseFixtureData,
} from "./fixture.types.js";

export const DEFAULT_ORGANIZATION_ID = "ORG-001";

export const SECONDARY_ORGANIZATION_ID = "ORG-002";

export const DUPLICATE_CHARGE_ID = "CHG-002";

export const DUPLICATE_CHARGE_AMOUNT_CENTS = 450_000;

export const INACTIVE_CUSTOMER_COUNT = 12;

export function createEnterpriseFixtureSeed(): EnterpriseFixtureData {
  const customers: CustomerRecord[] = Array.from({ length: 20 }, (_, index) => {
    const number = index + 1;

    const suffix = String(number).padStart(3, "0");

    return {
      id: `CUS-${suffix}`,
      organizationId: DEFAULT_ORGANIZATION_ID,

      name: `Demo Customer ${suffix}`,

      email: `customer${suffix}@example.com`,

      status: number <= 8 ? CustomerStatus.ACTIVE : CustomerStatus.INACTIVE,
    };
  });

  customers.push({
    id: "CUS-101",
    organizationId: SECONDARY_ORGANIZATION_ID,
    name: "Secondary Organization Customer",
    email: "customer101@example.com",
    status: CustomerStatus.INACTIVE,
  });

  return {
    customers,

    invoices: [
      {
        id: "INV-001",
        organizationId: DEFAULT_ORGANIZATION_ID,
        customerId: "CUS-001",
        amountCents: DUPLICATE_CHARGE_AMOUNT_CENTS,
        currency: "USD",
        status: "paid",
      },
      {
        id: "INV-101",
        organizationId: SECONDARY_ORGANIZATION_ID,
        customerId: "CUS-101",
        amountCents: 25_000,
        currency: "USD",
        status: "paid",
      },
    ],

    charges: [
      {
        id: "CHG-001",
        organizationId: DEFAULT_ORGANIZATION_ID,
        customerId: "CUS-001",
        invoiceId: "INV-001",
        amountCents: DUPLICATE_CHARGE_AMOUNT_CENTS,
        currency: "USD",
        duplicateOf: null,
        refundedCents: 0,
      },
      {
        id: DUPLICATE_CHARGE_ID,
        organizationId: DEFAULT_ORGANIZATION_ID,
        customerId: "CUS-001",
        invoiceId: "INV-001",
        amountCents: DUPLICATE_CHARGE_AMOUNT_CENTS,
        currency: "USD",
        duplicateOf: "CHG-001",
        refundedCents: 0,
      },
      {
        id: "CHG-101",
        organizationId: SECONDARY_ORGANIZATION_ID,
        customerId: "CUS-101",
        invoiceId: "INV-101",
        amountCents: 25_000,
        currency: "USD",
        duplicateOf: null,
        refundedCents: 0,
      },
    ],

    notifications: [
      {
        id: "NOTIFICATION-SEED-001",
        organizationId: DEFAULT_ORGANIZATION_ID,
        recipients: ["customer001@example.com"],
        subject: "Payment received",
        message: "Your simulated payment was received.",
        status: "sent",
        simulated: true,
      },
      {
        id: "NOTIFICATION-SEED-101",
        organizationId: SECONDARY_ORGANIZATION_ID,
        recipients: ["customer101@example.com"],
        subject: "Payment received",
        message: "Your simulated payment was received.",
        status: "sent",
        simulated: true,
      },
    ],
  };
}
