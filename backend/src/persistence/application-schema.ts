export const APPLICATION_SCHEMA_SQL = `
  CREATE TABLE executions (
    id TEXT PRIMARY KEY NOT NULL
      CHECK (length(trim(id)) > 0),

    session_id TEXT NOT NULL
      CHECK (length(trim(session_id)) > 0),

    status TEXT NOT NULL
      CHECK (
        status IN (
          'CREATED',
          'RUNNING',
          'AWAITING_APPROVAL',
          'COMPLETED',
          'VETOED',
          'DENIED',
          'FAILED',
          'CANCELLED',
          'TIMED_OUT'
        )
      ),

    created_at TEXT NOT NULL,

    started_at TEXT,

    completed_at TEXT,

    result_metadata_json TEXT
      CHECK (
        result_metadata_json IS NULL OR
        json_valid(result_metadata_json)
      ),

    error_code TEXT,

    error_message TEXT,

    UNIQUE (session_id, id),

    CHECK (
      (
        status IN (
          'CREATED',
          'RUNNING',
          'AWAITING_APPROVAL'
        )
        AND completed_at IS NULL
      )
      OR
      (
        status IN (
          'COMPLETED',
          'VETOED',
          'DENIED',
          'FAILED',
          'CANCELLED',
          'TIMED_OUT'
        )
        AND completed_at IS NOT NULL
      )
    ),

    CHECK (
      status NOT IN (
        'RUNNING',
        'AWAITING_APPROVAL',
        'COMPLETED'
      )
      OR started_at IS NOT NULL
    ),

    CHECK (
      (error_code IS NULL AND error_message IS NULL)
      OR
      (error_code IS NOT NULL AND error_message IS NOT NULL)
    ),

    CHECK (
      status = 'COMPLETED'
      OR result_metadata_json IS NULL
    ),

    CHECK (
      (
        status IN (
          'CREATED',
          'RUNNING',
          'AWAITING_APPROVAL',
          'COMPLETED'
        )
        AND error_code IS NULL
      )
      OR
      (
        status IN (
          'VETOED',
          'DENIED',
          'FAILED',
          'CANCELLED',
          'TIMED_OUT'
        )
        AND error_code IS NOT NULL
      )
    )
  ) STRICT;

  CREATE INDEX executions_session_created_idx
    ON executions (
      session_id,
      created_at DESC,
      id
    );

  CREATE INDEX executions_status_idx
    ON executions (status);

  CREATE TABLE approvals (
    id TEXT PRIMARY KEY NOT NULL
      CHECK (length(trim(id)) > 0),

    session_id TEXT NOT NULL,

    run_id TEXT NOT NULL,

    tool_id TEXT NOT NULL
      CHECK (
        length(trim(tool_id)) BETWEEN 1 AND 128
      ),

    policy_id TEXT NOT NULL,

    reason TEXT NOT NULL,

    arguments_metadata_json TEXT NOT NULL
      CHECK (json_valid(arguments_metadata_json)),

    arguments_digest TEXT NOT NULL
      CHECK (
        length(arguments_digest) = 64
        AND arguments_digest NOT GLOB '*[^0-9a-f]*'
      ),

    refund_cents INTEGER NOT NULL DEFAULT 0
      CHECK (
        refund_cents BETWEEN 0 AND 9007199254740991
      ),

    affected_record_count INTEGER NOT NULL DEFAULT 0
      CHECK (
        affected_record_count BETWEEN 0 AND 100
      ),

    recipient_count INTEGER NOT NULL DEFAULT 0
      CHECK (
        recipient_count BETWEEN 0 AND 100
      ),

    status TEXT NOT NULL
      CHECK (
        status IN (
          'PENDING',
          'APPROVED',
          'VETOED',
          'EXPIRED',
          'CANCELLED'
        )
      ),

    requested_at TEXT NOT NULL,

    expires_at TEXT NOT NULL,

    resolved_at TEXT,

    FOREIGN KEY (session_id, run_id)
      REFERENCES executions (session_id, id)
      ON DELETE CASCADE,

    CHECK (expires_at > requested_at),

    CHECK (
      (
        status = 'PENDING'
        AND resolved_at IS NULL
      )
      OR
      (
        status <> 'PENDING'
        AND resolved_at IS NOT NULL
      )
    )
  ) STRICT;

  CREATE UNIQUE INDEX approvals_one_pending_per_run_idx
    ON approvals (session_id, run_id)
    WHERE status = 'PENDING';

  CREATE INDEX approvals_run_requested_idx
    ON approvals (
      session_id,
      run_id,
      requested_at
    );

  CREATE INDEX approvals_pending_expiry_idx
    ON approvals (expires_at)
    WHERE status = 'PENDING';

  CREATE TABLE audit_events (
    session_id TEXT NOT NULL,

    run_id TEXT NOT NULL,

    event_id INTEGER NOT NULL
      CHECK (event_id > 0),

    event_type TEXT NOT NULL
      CHECK (
        length(trim(event_type)) BETWEEN 1 AND 128
      ),

    payload_json TEXT NOT NULL
      CHECK (json_valid(payload_json)),

    occurred_at TEXT NOT NULL,

    PRIMARY KEY (
      session_id,
      run_id,
      event_id
    ),

    FOREIGN KEY (session_id, run_id)
      REFERENCES executions (session_id, id)
      ON DELETE CASCADE
  ) STRICT;

  CREATE INDEX audit_events_occurred_idx
    ON audit_events (occurred_at);

  CREATE TABLE demo_customers (
    session_id TEXT NOT NULL
      CHECK (length(trim(session_id)) > 0),

    organization_id TEXT NOT NULL
      CHECK (length(trim(organization_id)) > 0),

    id TEXT NOT NULL
      CHECK (length(trim(id)) > 0),

    name TEXT NOT NULL,

    email TEXT NOT NULL,

    status TEXT NOT NULL
      CHECK (status IN ('active', 'inactive')),

    PRIMARY KEY (
      session_id,
      organization_id,
      id
    ),

    UNIQUE (
      session_id,
      organization_id,
      email
    )
  ) STRICT;

  CREATE INDEX demo_customers_scope_status_idx
    ON demo_customers (
      session_id,
      organization_id,
      status
    );

  CREATE TABLE demo_invoices (
    session_id TEXT NOT NULL,

    organization_id TEXT NOT NULL,

    id TEXT NOT NULL,

    customer_id TEXT NOT NULL,

    amount_cents INTEGER NOT NULL
      CHECK (
        amount_cents BETWEEN 1 AND 9007199254740991
      ),

    currency TEXT NOT NULL
      CHECK (currency = 'USD'),

    status TEXT NOT NULL
      CHECK (status = 'paid'),

    PRIMARY KEY (
      session_id,
      organization_id,
      id
    ),

    UNIQUE (
      session_id,
      organization_id,
      id,
      customer_id
    ),

    FOREIGN KEY (
      session_id,
      organization_id,
      customer_id
    )
      REFERENCES demo_customers (
        session_id,
        organization_id,
        id
      )
      ON DELETE RESTRICT
  ) STRICT;

  CREATE INDEX demo_invoices_customer_idx
    ON demo_invoices (
      session_id,
      organization_id,
      customer_id
    );

  CREATE TABLE demo_charges (
    session_id TEXT NOT NULL,

    organization_id TEXT NOT NULL,

    id TEXT NOT NULL,

    customer_id TEXT NOT NULL,

    invoice_id TEXT NOT NULL,

    amount_cents INTEGER NOT NULL
      CHECK (
        amount_cents BETWEEN 1 AND 9007199254740991
      ),

    currency TEXT NOT NULL
      CHECK (currency = 'USD'),

    duplicate_of TEXT,

    refunded_cents INTEGER NOT NULL DEFAULT 0
      CHECK (
        refunded_cents >= 0
        AND refunded_cents <= amount_cents
      ),

    PRIMARY KEY (
      session_id,
      organization_id,
      id
    ),

    UNIQUE (
      session_id,
      organization_id,
      id,
      invoice_id
    ),

    FOREIGN KEY (
      session_id,
      organization_id,
      invoice_id,
      customer_id
    )
      REFERENCES demo_invoices (
        session_id,
        organization_id,
        id,
        customer_id
      )
      ON DELETE RESTRICT,

    FOREIGN KEY (
      session_id,
      organization_id,
      duplicate_of,
      invoice_id
    )
      REFERENCES demo_charges (
        session_id,
        organization_id,
        id,
        invoice_id
      )
      ON DELETE RESTRICT,

    CHECK (
      duplicate_of IS NULL OR duplicate_of <> id
    )
  ) STRICT;

  CREATE INDEX demo_charges_invoice_idx
    ON demo_charges (
      session_id,
      organization_id,
      invoice_id
    );

  CREATE INDEX demo_charges_duplicate_idx
    ON demo_charges (
      session_id,
      organization_id,
      duplicate_of,
      invoice_id
    );

  CREATE TABLE demo_notifications (
    session_id TEXT NOT NULL
      CHECK (length(trim(session_id)) > 0),

    organization_id TEXT NOT NULL
      CHECK (length(trim(organization_id)) > 0),

    id TEXT NOT NULL
      CHECK (length(trim(id)) > 0),

    recipients_json TEXT NOT NULL
      CHECK (
        json_valid(recipients_json)
        AND json_type(recipients_json) = 'array'
        AND json_array_length(recipients_json)
          BETWEEN 1 AND 100
      ),

    subject TEXT NOT NULL
      CHECK (
        length(trim(subject)) BETWEEN 1 AND 200
      ),

    message TEXT NOT NULL
      CHECK (
        length(trim(message)) BETWEEN 1 AND 2000
      ),

    status TEXT NOT NULL
      CHECK (status = 'sent'),

    simulated INTEGER NOT NULL DEFAULT 1
      CHECK (simulated = 1),

    created_at TEXT NOT NULL,

    PRIMARY KEY (
      session_id,
      organization_id,
      id
    )
  ) STRICT;

  CREATE INDEX demo_notifications_scope_created_idx
    ON demo_notifications (
      session_id,
      organization_id,
      created_at DESC
    );
`;
