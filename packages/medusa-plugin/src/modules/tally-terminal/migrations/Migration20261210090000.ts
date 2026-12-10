import { Migration } from '@medusajs/framework/mikro-orm/migrations'

// Card legs on a Stripe smart reader (ADR 0027 section 2).
export class Migration20261210090000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`create table tally_terminal_payment (id text primary key, client_payment_id text not null,
      register_id text null, payment_collection_id text null, payment_session_id text null, payment_intent_id text null,
      amount_minor bigint not null, currency_code text not null, reader_id text not null,
      state text not null default 'pending' check (state in ('pending', 'authorized', 'declined', 'cancelled', 'recorded')),
      order_id text null,
      capture_state text not null default 'none' check (capture_state in ('none', 'captured', 'failed', 'uncertain')),
      processed_at timestamptz null,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz null);
    create unique index "IDX_tally_terminal_payment_client_payment_id" on tally_terminal_payment (client_payment_id);
    create index "IDX_tally_terminal_payment_deleted_at" on tally_terminal_payment (deleted_at) where deleted_at is null;`)
  }
  override async down(): Promise<void> {
    this.addSql('drop table tally_terminal_payment;')
  }
}
