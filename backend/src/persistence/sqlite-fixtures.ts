import {
  createEnterpriseFixtureSeed,
  DEFAULT_ORGANIZATION_ID,
  SECONDARY_ORGANIZATION_ID,
} from "../tools/fixtures/enterprise-fixture.seed.js";

import type {
  EnterpriseFixtureData,
  CustomerRecord,
  InvoiceRecord,
  ChargeRecord,
  NotificationRecord,
} from "../tools/fixtures/fixture.types.js";

import type { EnterpriseFixtureStore } from "../tools/fixtures/enterprise-fixture-store.js";

import type { ExecutionRepository } from "./execution-repository.js";

export class SqliteFixtures {
  constructor(
    readonly repository: ExecutionRepository,
    readonly sessionId: string,
    readonly organizationId = DEFAULT_ORGANIZATION_ID,
  ) {
    if (
      !sessionId.trim() ||
      (organizationId !== DEFAULT_ORGANIZATION_ID &&
        organizationId !== SECONDARY_ORGANIZATION_ID)
    ) {
      throw new Error("Invalid fixture scope");
    }

    this.repository.transaction(() => {
      this.#initialize();
    });
  }

  #initialize(): void {
    const db = this.repository.database.connection;

    // Every supported fixture organization has an
    // invoice. Demo operations never delete invoices.
    const initialized = db
      .prepare(
        `
      SELECT 1
      FROM demo_invoices
      WHERE session_id = ? AND organization_id = ?
      LIMIT 1
    `,
      )
      .get(this.sessionId, this.organizationId);

    if (initialized) {
      return;
    }

    const seed = createEnterpriseFixtureSeed();

    for (const customer of seed.customers) {
      if (customer.organizationId !== this.organizationId) {
        continue;
      }

      db.prepare(
        `
        INSERT INTO demo_customers (
          session_id,
          organization_id,
          id,
          name,
          email,
          status
        )
        VALUES (?, ?, ?, ?, ?, ?)
      `,
      ).run(
        this.sessionId,
        this.organizationId,
        customer.id,
        customer.name,
        customer.email,
        customer.status,
      );
    }

    for (const invoice of seed.invoices) {
      if (invoice.organizationId !== this.organizationId) {
        continue;
      }

      db.prepare(
        `
        INSERT INTO demo_invoices (
          session_id,
          organization_id,
          id,
          customer_id,
          amount_cents,
          currency,
          status
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
      ).run(
        this.sessionId,
        this.organizationId,
        invoice.id,
        invoice.customerId,
        invoice.amountCents,
        invoice.currency,
        invoice.status,
      );
    }

    // Original charges must precede duplicate charges.
    const charges = [...seed.charges].sort(
      (left, right) =>
        Number(left.duplicateOf !== null) - Number(right.duplicateOf !== null),
    );

    for (const charge of charges) {
      if (charge.organizationId !== this.organizationId) {
        continue;
      }

      db.prepare(
        `
        INSERT INTO demo_charges (
          session_id,
          organization_id,
          id,
          customer_id,
          invoice_id,
          amount_cents,
          currency,
          duplicate_of,
          refunded_cents
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      ).run(
        this.sessionId,
        this.organizationId,
        charge.id,
        charge.customerId,
        charge.invoiceId,
        charge.amountCents,
        charge.currency,
        charge.duplicateOf,
        charge.refundedCents,
      );
    }

    for (const notification of seed.notifications) {
      if (notification.organizationId === this.organizationId) {
        this.#insertNotification(notification);
      }
    }
  }

  load(): EnterpriseFixtureData {
    const db = this.repository.database.connection;

    const customers = db
      .prepare(
        `
      SELECT
        id,
        organization_id AS organizationId,
        name,
        email,
        status
      FROM demo_customers
      WHERE session_id = ? AND organization_id = ?
      ORDER BY id
    `,
      )
      .all(this.sessionId, this.organizationId) as unknown as CustomerRecord[];

    const invoices = db
      .prepare(
        `
      SELECT
        id,
        organization_id AS organizationId,
        customer_id AS customerId,
        amount_cents AS amountCents,
        currency,
        status
      FROM demo_invoices
      WHERE session_id = ? AND organization_id = ?
      ORDER BY id
    `,
      )
      .all(this.sessionId, this.organizationId) as unknown as InvoiceRecord[];

    const charges = db
      .prepare(
        `
      SELECT
        id,
        organization_id AS organizationId,
        customer_id AS customerId,
        invoice_id AS invoiceId,
        amount_cents AS amountCents,
        currency,
        duplicate_of AS duplicateOf,
        refunded_cents AS refundedCents
      FROM demo_charges
      WHERE session_id = ? AND organization_id = ?
      ORDER BY id
    `,
      )
      .all(this.sessionId, this.organizationId) as unknown as ChargeRecord[];

    const notificationRows = db
      .prepare(
        `
      SELECT
        id,
        organization_id,
        recipients_json,
        subject,
        message
      FROM demo_notifications
      WHERE session_id = ? AND organization_id = ?
      ORDER BY created_at, id
    `,
      )
      .all(this.sessionId, this.organizationId);

    const notifications: NotificationRecord[] = notificationRows.map((row) => ({
      id: String(row.id),

      organizationId: String(row.organization_id),

      recipients: JSON.parse(String(row.recipients_json)) as string[],

      subject: String(row.subject),

      message: String(row.message),

      status: "sent",

      simulated: true,
    }));

    return {
      customers,
      invoices,
      charges,
      notifications,
    };
  }

  // Called only inside the owning mutation transaction.
  persistChanges(before: EnterpriseFixtureData, after: EnterpriseFixtureStore) {
    const db = this.repository.database.connection;

    let refundCents = 0;

    let deletedRecords = 0;

    let notificationRecipients = 0;

    const currentCustomerIds = new Set(
      after.listCustomers().map((customer) => customer.id),
    );

    for (const customer of before.customers) {
      if (currentCustomerIds.has(customer.id)) {
        continue;
      }

      const deleted = db
        .prepare(
          `
        DELETE FROM demo_customers
        WHERE
          session_id = ?
          AND organization_id = ?
          AND id = ?
          AND status = 'inactive'
      `,
        )
        .run(this.sessionId, this.organizationId, customer.id);

      if (Number(deleted.changes) !== 1) {
        throw new Error("Scoped customer deletion failed");
      }

      deletedRecords += 1;
    }

    const previousCharges = new Map(
      before.charges.map((charge) => [charge.id, charge]),
    );

    for (const charge of after.listCharges()) {
      const previous = previousCharges.get(charge.id);

      if (!previous) {
        throw new Error("Unexpected fixture charge creation");
      }

      const difference = charge.refundedCents - previous.refundedCents;

      if (difference === 0) {
        continue;
      }

      if (difference < 0) {
        throw new Error("Unexpected refund reversal");
      }

      const updated = db
        .prepare(
          `
        UPDATE demo_charges
        SET refunded_cents = ?
        WHERE
          session_id = ?
          AND organization_id = ?
          AND id = ?
          AND refunded_cents = ?
      `,
        )
        .run(
          charge.refundedCents,
          this.sessionId,
          this.organizationId,
          charge.id,
          previous.refundedCents,
        );

      if (Number(updated.changes) !== 1) {
        throw new Error("Scoped charge update failed");
      }

      refundCents += difference;
    }

    const previousNotifications = new Set(
      before.notifications.map((notification) => notification.id),
    );

    for (const notification of after.listNotifications()) {
      if (previousNotifications.has(notification.id)) {
        continue;
      }

      this.#insertNotification(notification);

      notificationRecipients += notification.recipients.length;
    }

    return {
      refundCents,
      deletedRecords,
      notificationRecipients,
    };
  }

  #insertNotification(notification: NotificationRecord): void {
    this.repository.database.connection
      .prepare(
        `
      INSERT INTO demo_notifications (
        session_id,
        organization_id,
        id,
        recipients_json,
        subject,
        message,
        status,
        simulated,
        created_at
      )
      VALUES (
        ?, ?, ?, ?, ?, ?, 'sent', 1, ?
      )
    `,
      )
      .run(
        this.sessionId,
        this.organizationId,
        notification.id,
        JSON.stringify(notification.recipients),

        // Do not retain arbitrary agent-generated content.
        "[redacted subject]",
        "[redacted message]",

        new Date().toISOString(),
      );
  }
}
