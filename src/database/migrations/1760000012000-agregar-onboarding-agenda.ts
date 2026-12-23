import { MigrationInterface, QueryRunner } from "typeorm";

export class AgregarOnboardingAgenda1760000012000 implements MigrationInterface {
  name = "AgregarOnboardingAgenda1760000012000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE tenants ADD COLUMN onboarding_profile jsonb');
    await queryRunner.query(`
      CREATE TABLE onboarding_conversations (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        version integer NOT NULL CHECK (version > 0),
        tenant_snapshot text NOT NULL,
        draft jsonb NOT NULL,
        history jsonb NOT NULL,
        applied_key varchar(120),
        applied_response jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, user_id),
        CHECK ((applied_key IS NULL) = (applied_response IS NULL))
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("DROP TABLE onboarding_conversations");
    await queryRunner.query("ALTER TABLE tenants DROP COLUMN onboarding_profile");
  }
}
