-- Google indexing of products, released in daily batches (admin page: /indexing).
-- Run once in Supabase: SQL Editor -> paste -> Run. Safe to run again.
-- Until this has run, every product page is "noindex" and the admin page asks for this file.

create table if not exists public.seo_index_settings (
    id          boolean primary key default true check (id),   -- always exactly one row
    batch_size  integer not null default 12 check (batch_size between 1 and 100),
    daily_limit integer not null default 15 check (daily_limit between 1 and 100),
    updated_by  text,
    updated_at  timestamptz not null default now()
);
insert into public.seo_index_settings (id) values (true) on conflict (id) do nothing;

-- A product without a row here is simply waiting in the queue.
create table if not exists public.seo_product_index (
    product_id        uuid primary key references public.hs_generic_product_brands (id) on delete cascade,
    status            text not null default 'queued' check (status in ('queued', 'released', 'held')),
    pinned_at         timestamptz,          -- moved to the front of the queue
    batch_no          integer,
    path              text,                 -- page address at the time of release
    released_at       timestamptz,
    released_by       text,
    google_verdict    text,                 -- PASS = the page is in Google
    google_coverage   text,                 -- Google's own wording
    google_canonical  text,
    google_last_crawl timestamptz,
    google_checked_at timestamptz,
    google_error      text,
    updated_at        timestamptz not null default now()
);
create index if not exists seo_product_index_status_idx on public.seo_product_index (status, released_at desc);

-- Only the backend (service role) may touch these.
alter table public.seo_index_settings enable row level security;
alter table public.seo_product_index enable row level security;
revoke all on public.seo_index_settings, public.seo_product_index from anon, authenticated;
grant all on public.seo_index_settings, public.seo_product_index to service_role;

-- Releases one batch. The settings row is locked first, so two admins (or a double click)
-- can never go past the daily limit or release a product twice. A day is an IST calendar day.
create or replace function public.seo_release_products(p_items jsonb, p_actor text)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
    v_limit integer;
    v_used  integer;
    v_batch integer;
    v_ids   jsonb;
begin
    select daily_limit into v_limit from seo_index_settings where id for update;

    select count(*) into v_used
      from seo_product_index
     where (released_at at time zone 'Asia/Kolkata')::date = (now() at time zone 'Asia/Kolkata')::date;

    select coalesce(max(batch_no), 0) + 1 into v_batch from seo_product_index;

    with wanted as (
        select (e.item ->> 'id')::uuid as product_id, e.item ->> 'path' as path
          from jsonb_array_elements(p_items) with ordinality as e(item, pos)
          left join seo_product_index x on x.product_id = (e.item ->> 'id')::uuid
         where coalesce(x.status, 'queued') = 'queued'
         order by e.pos
         limit greatest(v_limit - v_used, 0)
    ), saved as (
        insert into seo_product_index as t (product_id, status, batch_no, path, released_at, released_by)
        select product_id, 'released', v_batch, path, now(), p_actor from wanted
        on conflict (product_id) do update
           set status = 'released', pinned_at = null, batch_no = excluded.batch_no, path = excluded.path,
               released_at = excluded.released_at, released_by = excluded.released_by,
               google_verdict = null, google_coverage = null, google_canonical = null,
               google_last_crawl = null, google_checked_at = null, google_error = null, updated_at = now()
        returning t.product_id
    )
    select coalesce(jsonb_agg(product_id), '[]'::jsonb) into v_ids from saved;

    return jsonb_build_object('batch_no', v_batch, 'released', v_ids, 'daily_limit', v_limit, 'used_before', v_used);
end;
$$;
revoke all on function public.seo_release_products(jsonb, text) from public, anon, authenticated;
grant execute on function public.seo_release_products(jsonb, text) to service_role;

-- The five products already suggested for "Request indexing" go to the front of the first batch.
insert into public.seo_product_index (product_id, status, pinned_at)
select id, 'queued', now()
  from public.hs_generic_product_brands
 where deleted_at is null
   and slug in ('cfl-thrust-bearing-51206-cfl', 'cfl-ucp-bearing-ucp-205-mm-cfl', 'flamix-hydraulic-oil-aw46-210ltr-flamix',
                'mp-3-grease-18kg-capizol', 'zerust-axxanol-33-210-ltr-zerust')
on conflict (product_id) do nothing;

notify pgrst, 'reload schema';
