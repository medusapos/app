import { Migration } from "@medusajs/framework/mikro-orm/migrations";

// The sale's signed cash rounding handed back with this refund (AUDIT 11). total_minor stays the exact Medusa money;
// by_method and refunds include the rounding.
export class Migration20261130090000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`alter table if exists "tally_refund" add column if not exists "cash_rounding_minor" bigint not null default 0;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "tally_refund" drop column if exists "cash_rounding_minor";`);
  }
}
