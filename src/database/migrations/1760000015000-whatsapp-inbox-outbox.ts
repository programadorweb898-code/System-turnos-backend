import {MigrationInterface,QueryRunner} from "typeorm";

export class WhatsappInboxOutbox1760000015000 implements MigrationInterface{
  name="WhatsappInboxOutbox1760000015000";
  async up(q:QueryRunner):Promise<void>{
    await q.query(`
      CREATE TABLE whatsapp_inbox (
        seq bigserial PRIMARY KEY,
        id uuid NOT NULL UNIQUE,
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
        phone_number_id varchar(32) NOT NULL,
        waba_id varchar(32) NOT NULL,
        sender varchar(16) NOT NULL,
        wamid varchar(512) NOT NULL,
        message_at timestamptz NOT NULL,
        kind varchar(8) NOT NULL CHECK(kind IN ('text','audio')),
        input_text varchar(4096),
        media_id varchar(32),
        mime_type varchar(128),
        sha256 varchar(128),
        transcript varchar(2000),
        confidence double precision CHECK(confidence>=0 AND confidence<=1),
        state varchar(16) NOT NULL DEFAULT 'pending'
          CHECK(state IN ('pending','processing','ready','sending','sent','failed','uncertain')),
        audio_state varchar(16) NOT NULL DEFAULT 'none'
          CHECK(audio_state IN ('none','pending','sending','sent','failed','uncertain')),
        response_text varchar(4096),
        proposal_pending boolean NOT NULL DEFAULT false,
        text_sent_at timestamptz,
        audio_text varchar(4096),
        outbound_wamid varchar(512),
        outbound_audio_wamid varchar(512),
        process_attempts integer NOT NULL DEFAULT 0,
        send_attempts integer NOT NULL DEFAULT 0,
        lease_token uuid,
        lease_until timestamptz,
        next_attempt_at timestamptz NOT NULL DEFAULT now(),
        error_code varchar(80),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE(phone_number_id,wamid),
        CHECK((kind='text' AND input_text IS NOT NULL AND media_id IS NULL)
              OR (kind='audio' AND media_id IS NOT NULL AND input_text IS NULL))
      );
      CREATE INDEX "IDX_whatsapp_work" ON whatsapp_inbox(state,next_attempt_at,seq);
      CREATE INDEX "IDX_whatsapp_customer" ON whatsapp_inbox(tenant_id,sender,seq);
    `);
  }
  async down(q:QueryRunner):Promise<void>{
    const [{existing}]=await q.query("SELECT EXISTS(SELECT 1 FROM whatsapp_inbox) AS existing");
    if(existing)throw new Error("No se puede descartar el historial WhatsApp existente sin revisión.");
    await q.query("DROP TABLE whatsapp_inbox");
  }
}
