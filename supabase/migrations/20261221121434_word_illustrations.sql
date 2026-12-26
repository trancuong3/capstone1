-- Server-only reviewed pictures. The frontend can never write an approval or
-- enumerate another family's practice topics through PostgREST.
begin;

create table public.wordillustrations (
  id uuid primary key default gen_random_uuid(),
  parentid uuid not null references public.profiles(id) on delete cascade,
  childid uuid not null references public.childprofiles(id) on delete cascade,
  bookid uuid not null references public.books(id) on delete cascade,
  pageid uuid not null references public.bookpages(id) on delete cascade,
  revisionid uuid not null references public.pagerevisions(id) on delete cascade,
  normalizedword varchar(120) not null,
  context_hash varchar(64) not null check (context_hash ~ '^[0-9a-f]{64}$'),
  status varchar(16) not null default 'PENDING' check (status in ('PENDING', 'READY', 'UNAVAILABLE')),
  lease_token uuid,
  retry_at timestamptz,
  attempts smallint not null default 1 check (attempts between 1 and 3),
  object_path text,
  image_sha256 varchar(64),
  moderation_receipt jsonb,
  provider_id varchar(120),
  model_id varchar(160),
  error_code varchar(120),
  createdat timestamptz not null default now(),
  updatedat timestamptz not null default now(),
  constraint uq_wordillustrations_child_context unique (childid, context_hash),
  constraint ck_wordillustrations_pending_lease check (
    (status = 'PENDING' and lease_token is not null and retry_at is not null)
    or (status <> 'PENDING' and lease_token is null)
  ),
  constraint ck_wordillustrations_ready_proof check (
    (status <> 'READY' and object_path is null and image_sha256 is null and moderation_receipt is null)
    or (
      status = 'READY' and retry_at is null and object_path is not null
      and image_sha256 is not null and image_sha256 ~ '^[0-9a-f]{64}$'
      and moderation_receipt is not null and jsonb_typeof(moderation_receipt) = 'object'
      and (moderation_receipt ->> 'image_sha256') is not distinct from image_sha256
      and (moderation_receipt ->> 'context_hash') is not distinct from context_hash
      and (moderation_receipt ->> 'meaning') is not distinct from 'MATCH'
    )
  )
);

create index ix_wordillustrations_child_word_status on public.wordillustrations (childid, normalizedword, status);
create index ix_wordillustrations_parent_updated on public.wordillustrations (parentid, updatedat);
create index ix_wordillustrations_book on public.wordillustrations (bookid);
create index ix_wordillustrations_page on public.wordillustrations (pageid);
create index ix_wordillustrations_revision on public.wordillustrations (revisionid);

alter table public.wordillustrations enable row level security;
revoke all on table public.wordillustrations from public, anon, authenticated;
grant select, insert, update, delete on table public.wordillustrations to service_role;

commit;
