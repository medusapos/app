import { Migration } from '@medusajs/framework/mikro-orm/migrations'

// Closure recount (ADR-093): corrections are appended beside the closure, which is never rewritten.
export class Migration20261203120000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`create table tally_register_closure_correction (
      id text primary key, closure_id text not null, sequence integer not null, correction_id text not null,
      type text not null, actor_id text not null, actor_name text not null, approver_id text null, approver_name text null,
      reason text not null, figures jsonb not null,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz null);
      create unique index "IDX_tally_register_closure_correction_replay" on tally_register_closure_correction (closure_id, correction_id);
      create unique index "IDX_tally_register_closure_correction_sequence" on tally_register_closure_correction (closure_id, sequence);
      create index "IDX_tally_register_closure_correction_deleted_at" on tally_register_closure_correction (deleted_at) where deleted_at is null;`);
  }
  override async down(): Promise<void> {
    this.addSql('drop table tally_register_closure_correction;')
  }
}
