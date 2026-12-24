import {MigrationInterface,QueryRunner} from "typeorm";
export class TwilioSandboxInbox1760000016000 implements MigrationInterface{
 name="TwilioSandboxInbox1760000016000";
 async up(q:QueryRunner){await q.query(`CREATE TABLE twilio_sandbox_inbox(
 seq bigserial PRIMARY KEY,id uuid NOT NULL UNIQUE,tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
 account_sid varchar(34) NOT NULL,message_sid varchar(34) NOT NULL,sender varchar(25) NOT NULL,recipient varchar(25) NOT NULL,
 kind varchar(12) NOT NULL CHECK(kind IN ('text','audio','unsupported')),input_text varchar(2000),media_path varchar(512),transcript varchar(2000),
 state varchar(12) NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','processing','ready','sending','sent','failed','uncertain')),
 response_text varchar(1600),proposal_code varchar(32),outbound_sid varchar(34),attempts int NOT NULL DEFAULT 0,sends int NOT NULL DEFAULT 0,
 lease uuid,lease_until timestamptz,next_attempt_at timestamptz NOT NULL DEFAULT now(),created_at timestamptz NOT NULL DEFAULT now(),error_code varchar(40),
 UNIQUE(account_sid,message_sid));
 CREATE INDEX idx_twilio_sandbox_work ON twilio_sandbox_inbox(state,next_attempt_at,seq);
 CREATE INDEX idx_twilio_sandbox_identity ON twilio_sandbox_inbox(tenant_id,account_sid,sender,recipient,seq);`);}
 async down(q:QueryRunner){const [{exists}]=await q.query("SELECT EXISTS(SELECT 1 FROM twilio_sandbox_inbox)");if(exists)throw new Error("No se puede descartar historial Twilio sin revisión.");await q.query("DROP TABLE twilio_sandbox_inbox");}
}
