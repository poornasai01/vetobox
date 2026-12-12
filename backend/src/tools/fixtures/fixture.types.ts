export const CustomerStatus = {
  ACTIVE: "active",
  INACTIVE: "inactive",
} as const;

export type CustomerStatus =
  (typeof CustomerStatus)[keyof typeof CustomerStatus];

export interface CustomerRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly name: string;
  readonly email: string;
  readonly status: CustomerStatus;
}

export interface InvoiceRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly customerId: string;
  readonly amountCents: number;
  readonly currency: "USD";
  readonly status: "paid";
}

export interface ChargeRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly customerId: string;
  readonly invoiceId: string;
  readonly amountCents: number;
  readonly currency: "USD";
  readonly duplicateOf: string | null;
  readonly refundedCents: number;
}

export interface NotificationRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly recipients: readonly string[];
  readonly subject: string;
  readonly message: string;
  readonly status: "sent";
  readonly simulated: true;
}

export interface EnterpriseFixtureData {
  readonly customers: readonly CustomerRecord[];
  readonly invoices: readonly InvoiceRecord[];
  readonly charges: readonly ChargeRecord[];
  readonly notifications: readonly NotificationRecord[];
}
