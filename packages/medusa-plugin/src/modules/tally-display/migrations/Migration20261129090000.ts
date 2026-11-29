import { Migration } from '@medusajs/framework/mikro-orm/migrations'

const STAMPS = 'created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz null'

export class Migration20261129090000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`alter table tally_display add column token_expires_at timestamptz null,
      add column token_seen boolean not null default true, add column prev_token_hash text null,
      add column prev_token_expires_at timestamptz null, add column prev_overlap_ends_at timestamptz null;
    create unique index "IDX_tally_display_prev_token" on tally_display (prev_token_hash) where prev_token_hash is not null;
    create table tally_display_retired_token (id text primary key, display_id text not null, expires_at timestamptz not null, ${STAMPS});
    create index "IDX_tally_display_retired_token_display" on tally_display_retired_token (display_id);`)
    // Tokens issued before expiry existed get 30 days from migration so older displays have time to reload into code that renews.
    this.addSql(`update tally_display set token_expires_at = now() + interval '30 days' where token_hash is not null;`)
  }

  override async down(): Promise<void> {
    this.addSql(`drop table tally_display_retired_token;
      alter table tally_display drop column token_expires_at, drop column token_seen, drop column prev_token_hash,
        drop column prev_token_expires_at, drop column prev_overlap_ends_at;`)
  }
}
