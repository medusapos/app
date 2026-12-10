import { Migration } from '@medusajs/framework/mikro-orm/migrations'

export class Migration20261210140000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`alter table tally_refund add column if not exists medusa_refunds jsonb not null default '[]';`)
    this.addSql(`do $$ begin if to_regclass('public.refund') is not null then
      update tally_refund t set medusa_refunds = jsonb_build_array(jsonb_build_object('paymentId', r.payment_id,
        'refundId', r.id, 'startedAt', t.money_started_at, 'totalMinor', t.total_minor)) from refund r
      where t.medusa_refund_id = r.id and t.medusa_refunds = '[]'; end if; end $$;`)
  }
  override async down(): Promise<void> { this.addSql('alter table tally_refund drop column if exists medusa_refunds;') }
}
