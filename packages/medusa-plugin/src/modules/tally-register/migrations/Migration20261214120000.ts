import { Migration } from '@medusajs/framework/mikro-orm/migrations'

// Register 5 count note (TallyUI #1218), additive, no backfill.
export class Migration20261214120000 extends Migration {
  override async up(): Promise<void> { this.addSql('alter table tally_register_closure add column count_note text null;') }
  override async down(): Promise<void> { this.addSql('alter table tally_register_closure drop column count_note;') }
}
