import { MigrationInterface, QueryRunner } from "typeorm";

export class IdentidadRecepcionista1760000013000 implements MigrationInterface {
  name = "IdentidadRecepcionista1760000013000";

  async up(queryRunner: QueryRunner): Promise<void> {
    // Los turnos existentes conservan todos sus datos y no adquieren
    // automáticamente identidad de canal por similitud del teléfono.
    await queryRunner.query(`
      ALTER TABLE appointments ADD CONSTRAINT "UQ_appointments_id_tenant" UNIQUE(id,tenant_id);
      CREATE TABLE receptionist_appointment_owners (
        appointment_id uuid PRIMARY KEY,
        tenant_id uuid NOT NULL,
        channel varchar(16) NOT NULL CHECK (channel IN ('simulator','whatsapp')),
        customer_key varchar(200) NOT NULL CHECK (length(btrim(customer_key)) > 0),
        created_at timestamptz NOT NULL DEFAULT now(),
        FOREIGN KEY (appointment_id,tenant_id) REFERENCES appointments(id,tenant_id) ON DELETE RESTRICT,
        UNIQUE(appointment_id,tenant_id,channel,customer_key)
      );
      CREATE INDEX "IDX_receptionist_owners_customer" ON receptionist_appointment_owners(tenant_id,channel,customer_key);
      CREATE TABLE receptionist_operations (
        tenant_id uuid NOT NULL,
        channel varchar(16) NOT NULL,
        customer_key varchar(200) NOT NULL,
        operation_id uuid NOT NULL,
        fingerprint char(64) NOT NULL,
        action varchar(16) NOT NULL CHECK (action IN ('book','cancel','reschedule')),
        appointment_id uuid NOT NULL,
        result jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant_id,channel,customer_key,operation_id),
        FOREIGN KEY (appointment_id,tenant_id,channel,customer_key)
          REFERENCES receptionist_appointment_owners(appointment_id,tenant_id,channel,customer_key) ON DELETE RESTRICT
      );
      ALTER TABLE appointment_changes
        ALTER COLUMN actor_user_id DROP NOT NULL,
        ADD COLUMN actor_channel varchar(16),
        ADD COLUMN actor_customer_key varchar(200),
        ADD CONSTRAINT "CK_appointment_changes_actor_identity" CHECK (
          (actor_user_id IS NOT NULL AND actor_channel IS NULL AND actor_customer_key IS NULL)
          OR
          (actor_user_id IS NULL AND actor_channel IS NOT NULL AND actor_channel IN ('simulator','whatsapp')
            AND actor_customer_key IS NOT NULL AND length(btrim(actor_customer_key)) > 0)
        );
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Rechaza rollback destructivo si ya se guardó auditoría de clientes.
    // Las identidades históricas no se falsifican para recuperar NOT NULL.
    const [{ exists }] = await queryRunner.query(`
      SELECT EXISTS(SELECT 1 FROM receptionist_appointment_owners)
        OR EXISTS(SELECT 1 FROM appointment_changes WHERE actor_user_id IS NULL) AS exists
    `);
    if (exists) throw new Error("No se puede revertir la identidad de canal con operaciones registradas.");
    await queryRunner.query(`
      ALTER TABLE appointment_changes DROP CONSTRAINT "CK_appointment_changes_actor_identity",
        DROP COLUMN actor_customer_key, DROP COLUMN actor_channel, ALTER COLUMN actor_user_id SET NOT NULL;
      DROP TABLE receptionist_operations;
      DROP TABLE receptionist_appointment_owners;
      ALTER TABLE appointments DROP CONSTRAINT "UQ_appointments_id_tenant";
    `);
  }
}
