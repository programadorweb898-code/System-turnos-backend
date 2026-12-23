import { MigrationInterface, QueryRunner } from "typeorm";

export class AgregarIntervaloTurnos1760000011000 implements MigrationInterface {
  name = "AgregarIntervaloTurnos1760000011000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "tenants" ADD COLUMN "appointment_interval_minutes" integer NOT NULL DEFAULT 15,
      ADD CONSTRAINT "CK_tenants_appointment_interval_minutes"
        CHECK ("appointment_interval_minutes" BETWEEN 1 AND 1440)
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "tenants" DROP CONSTRAINT "CK_tenants_appointment_interval_minutes",
      DROP COLUMN "appointment_interval_minutes"
    `);
  }
}
