import { Migration } from '@medusajs/framework/mikro-orm/migrations'

export class Migration20270105120000 extends Migration {
  override async up(): Promise<void> { this.addSql('alter table tally_register_closure add column held_payments jsonb null;') }
  override async down(): Promise<void> { this.addSql('alter table tally_register_closure drop column held_payments;') }
}
