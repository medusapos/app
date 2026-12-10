import { Migration } from '@medusajs/framework/mikro-orm/migrations'

export class Migration20261210120000 extends Migration {
  override async up(): Promise<void> {
    this.addSql('create index if not exists "IDX_tally_terminal_payment_payment_intent_id" on tally_terminal_payment (payment_intent_id) where deleted_at is null;')
  }
  override async down(): Promise<void> {
    this.addSql('drop index if exists "IDX_tally_terminal_payment_payment_intent_id";')
  }
}
