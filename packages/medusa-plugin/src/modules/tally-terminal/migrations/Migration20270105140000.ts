import { Migration } from '@medusajs/framework/mikro-orm/migrations'

export class Migration20270105140000 extends Migration {
  override async up(): Promise<void> {
    this.addSql('alter table if exists "tally_terminal_payment" add column if not exists "hold_released" boolean null;')
  }
  override async down(): Promise<void> {
    this.addSql('alter table if exists "tally_terminal_payment" drop column if exists "hold_released";')
  }
}
