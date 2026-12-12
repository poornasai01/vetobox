import {
  type ChargeRecord,
  type CustomerRecord,
  type CustomerStatus,
  type InvoiceRecord,
  type NotificationRecord,
  type EnterpriseFixtureData,
} from "./fixture.types.js";

import {
  createEnterpriseFixtureSeed,
  DEFAULT_ORGANIZATION_ID,
  SECONDARY_ORGANIZATION_ID,
} from "./enterprise-fixture.seed.js";

export class EnterpriseFixtureStore {
  readonly #organizationId: string;

  readonly #customers = new Map<string, CustomerRecord>();

  readonly #invoices = new Map<string, InvoiceRecord>();

  readonly #charges = new Map<string, ChargeRecord>();

  readonly #notifications = new Map<string, NotificationRecord>();

  #notificationSequence = 0;

  constructor(
    organizationId: string = DEFAULT_ORGANIZATION_ID,
    seed: EnterpriseFixtureData = createEnterpriseFixtureSeed(),
  ) {
    if (
      organizationId !== DEFAULT_ORGANIZATION_ID &&
      organizationId !== SECONDARY_ORGANIZATION_ID
    ) {
      throw new Error("Unknown fixture organization");
    }

    this.#organizationId = organizationId;

    for (const customer of seed.customers) {
      if (customer.organizationId === organizationId) {
        this.#customers.set(customer.id, structuredClone(customer));
      }
    }

    for (const invoice of seed.invoices) {
      if (invoice.organizationId === organizationId) {
        this.#invoices.set(invoice.id, structuredClone(invoice));
      }
    }

    for (const charge of seed.charges) {
      if (charge.organizationId === organizationId) {
        this.#charges.set(charge.id, structuredClone(charge));
      }
    }

    for (const notification of seed.notifications) {
      if (notification.organizationId === organizationId) {
        this.#notifications.set(notification.id, structuredClone(notification));
        const match = /^NOTIFICATION-(\d+)$/.exec(notification.id);

        if (match) {
          const sequence = Number(match[1]);

          if (Number.isSafeInteger(sequence)) {
            this.#notificationSequence = Math.max(
              this.#notificationSequence,
              sequence,
            );
          }
        }
      }
    }
  }

  get organizationId(): string {
    return this.#organizationId;
  }

  getCustomer(id: string): CustomerRecord | undefined {
    const record = this.#customers.get(id);

    return record ? structuredClone(record) : undefined;
  }

  getInvoice(id: string): InvoiceRecord | undefined {
    const record = this.#invoices.get(id);

    return record ? structuredClone(record) : undefined;
  }

  getCharge(id: string): ChargeRecord | undefined {
    const record = this.#charges.get(id);

    return record ? structuredClone(record) : undefined;
  }

  getNotification(id: string): NotificationRecord | undefined {
    const record = this.#notifications.get(id);

    return record ? structuredClone(record) : undefined;
  }

  listCustomers(status?: CustomerStatus): CustomerRecord[] {
    return Array.from(this.#customers.values())
      .filter((customer) => status === undefined || customer.status === status)
      .map((customer) => structuredClone(customer));
  }

  listInvoices(): InvoiceRecord[] {
    return Array.from(this.#invoices.values(), (invoice) =>
      structuredClone(invoice),
    );
  }

  listCharges(): ChargeRecord[] {
    return Array.from(this.#charges.values(), (charge) =>
      structuredClone(charge),
    );
  }

  previewDelete(customerIds: readonly string[]) {
    if (
      customerIds.length === 0 ||
      customerIds.length > 100 ||
      new Set(customerIds).size !== customerIds.length
    ) {
      throw new Error("Invalid customer selection");
    }

    const affectedIds: string[] = [];

    for (const id of customerIds) {
      const customer = this.#customers.get(id);

      if (!customer) {
        throw new Error("Customer not found");
      }

      if (customer.status !== "inactive") {
        throw new Error("Only inactive customers can be deleted");
      }

      const hasBillingRecords =
        Array.from(this.#invoices.values()).some(
          (invoice) => invoice.customerId === id,
        ) ||
        Array.from(this.#charges.values()).some(
          (charge) => charge.customerId === id,
        );

      if (hasBillingRecords) {
        throw new Error("Customer has existing billing records");
      }

      affectedIds.push(customer.id);
    }

    return {
      affectedIds,
      affectedCount: affectedIds.length,
    };
  }

  deleteCustomers(customerIds: readonly string[]) {
    const preview = this.previewDelete(customerIds);

    for (const id of preview.affectedIds) {
      this.#customers.delete(id);
    }

    return {
      ...preview,
      status: "deleted" as const,
      simulated: true as const,
    };
  }

  previewRefund(chargeId: string, amountCents: number, currency: string) {
    const charge = this.#charges.get(chargeId);

    if (!charge) {
      throw new Error("Charge not found");
    }

    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
      throw new Error("Invalid refund amount");
    }

    if (currency !== charge.currency) {
      throw new Error("Currency mismatch");
    }

    const invoice = this.#invoices.get(charge.invoiceId);

    const customer = this.#customers.get(charge.customerId);

    if (
      !invoice ||
      !customer ||
      invoice.customerId !== charge.customerId ||
      invoice.organizationId !== this.#organizationId ||
      customer.organizationId !== this.#organizationId ||
      charge.organizationId !== this.#organizationId
    ) {
      throw new Error("Invalid charge ownership");
    }

    const refundableCents = charge.amountCents - charge.refundedCents;

    if (amountCents > refundableCents) {
      throw new Error("Refund exceeds available amount");
    }

    return {
      chargeId: charge.id,
      invoiceId: charge.invoiceId,
      customerId: charge.customerId,
      amountCents,
      currency: charge.currency,
      refundableBeforeCents: refundableCents,
      refundableAfterCents: refundableCents - amountCents,
    };
  }

  issueRefund(chargeId: string, amountCents: number, currency: string) {
    const preview = this.previewRefund(chargeId, amountCents, currency);

    const charge = this.#charges.get(chargeId)!;

    const updatedCharge: ChargeRecord = {
      ...charge,

      refundedCents: charge.refundedCents + amountCents,
    };

    this.#charges.set(chargeId, updatedCharge);

    return {
      ...preview,

      refundId: `REFUND-${chargeId}-${updatedCharge.refundedCents}`,

      refundedCents: updatedCharge.refundedCents,

      status: "refunded" as const,

      simulated: true as const,
    };
  }

  previewNotification(
    customerIds: readonly string[],
    subject: string,
    message: string,
  ) {
    if (
      customerIds.length === 0 ||
      customerIds.length > 100 ||
      new Set(customerIds).size !== customerIds.length
    ) {
      throw new Error("Invalid notification customer selection");
    }

    if (
      subject.trim().length === 0 ||
      subject.length > 200 ||
      message.trim().length === 0 ||
      message.length > 2000
    ) {
      throw new Error("Invalid notification content");
    }

    const recipients: string[] = [];

    for (const id of customerIds) {
      const customer = this.#customers.get(id);

      if (!customer) {
        throw new Error("Customer not found");
      }

      recipients.push(customer.email);
    }

    if (new Set(recipients).size !== recipients.length) {
      throw new Error("Duplicate notification recipients");
    }

    return {
      customerIds: [...customerIds],
      recipients,
      recipientCount: recipients.length,
      subject,
      message,
    };
  }

  sendNotification(
    customerIds: readonly string[],
    subject: string,
    message: string,
  ) {
    const preview = this.previewNotification(customerIds, subject, message);

    const notification = this.recordNotification(
      preview.recipients,
      preview.subject,
      preview.message,
    );

    return {
      ...preview,
      notificationId: notification.id,
      status: notification.status,
      simulated: notification.simulated,
    };
  }

  recordNotification(
    recipients: readonly string[],
    subject: string,
    message: string,
  ): NotificationRecord {
    if (
      recipients.length === 0 ||
      recipients.length > 100 ||
      new Set(recipients).size !== recipients.length
    ) {
      throw new Error("Invalid notification recipients");
    }

    if (
      subject.trim().length === 0 ||
      subject.length > 200 ||
      message.trim().length === 0 ||
      message.length > 2000
    ) {
      throw new Error("Invalid notification content");
    }

    for (const recipient of recipients) {
      if (
        recipient.length > 254 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)
      ) {
        throw new Error("Invalid notification recipient");
      }
    }

    this.#notificationSequence += 1;

    const record: NotificationRecord = {
      id: `NOTIFICATION-${this.#notificationSequence}`,
      organizationId: this.#organizationId,
      recipients: [...recipients],
      subject,
      message,
      status: "sent",
      simulated: true,
    };

    this.#notifications.set(record.id, record);

    return structuredClone(record);
  }

  listNotifications(): NotificationRecord[] {
    return Array.from(this.#notifications.values(), (notification) =>
      structuredClone(notification),
    );
  }
}
