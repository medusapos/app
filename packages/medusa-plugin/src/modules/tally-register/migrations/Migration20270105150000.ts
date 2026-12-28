import { Migration } from '@medusajs/framework/mikro-orm/migrations'

export class Migration20270105150000 extends Migration {
  override async up(): Promise<void> { this.addSql('alter table tally_register_closure add column left_out jsonb null, add column late_payments jsonb null;') }
  override async down(): Promise<void> { this.addSql('alter table tally_register_closure drop column left_out, drop column late_payments;') }
}
