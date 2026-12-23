import { MigrationInterface, QueryRunner } from "typeorm";

export class AgregarConversacionesRecepcionista1760000014000 implements MigrationInterface {
  name = "AgregarConversacionesRecepcionista1760000014000";
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE receptionist_conversations (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
        channel varchar(16) NOT NULL CHECK (channel IN ('simulator','whatsapp')),
        customer_key varchar(200) NOT NULL,
        phone varchar(16) NOT NULL,
        version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
        history jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(history)='array'),
        pending jsonb,
        last_offer jsonb,
        active_message_id uuid, active_token uuid, active_until timestamptz,
        active_execution boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT UQ_receptionist_identity UNIQUE (tenant_id,channel,customer_key),
        CONSTRAINT CK_receptionist_active CHECK (
          (active_message_id IS NULL AND active_token IS NULL AND active_until IS NULL AND active_execution=false)
          OR (active_message_id IS NOT NULL AND active_token IS NOT NULL AND active_until IS NOT NULL))
      );
      CREATE TABLE receptionist_events (
        conversation_id uuid NOT NULL REFERENCES receptionist_conversations(id) ON DELETE RESTRICT,
        message_id uuid NOT NULL,
        fingerprint char(64) NOT NULL,
        previous_pending jsonb,
        status_code integer,
        response jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        finished_at timestamptz,
        PRIMARY KEY (conversation_id,message_id),
        CONSTRAINT CK_receptionist_event_result CHECK (
          (status_code IS NULL AND response IS NULL AND finished_at IS NULL)
          OR (status_code BETWEEN 200 AND 599 AND response IS NOT NULL AND finished_at IS NOT NULL))
      )
    `);
  }
  async down(q: QueryRunner): Promise<void> {
    await q.query("DROP TABLE receptionist_events");
    await q.query("DROP TABLE receptionist_conversations");
  }
}
