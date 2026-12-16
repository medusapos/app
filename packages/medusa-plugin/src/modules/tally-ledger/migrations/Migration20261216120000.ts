import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261216120000 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "tally_refund" add column if not exists "stripe_mismatch_at" timestamptz null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "tally_refund" drop column if exists "stripe_mismatch_at";`);
  }

}
