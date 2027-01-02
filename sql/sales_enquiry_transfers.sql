-- Splitting and transferring enquiries between salespeople.
-- Run once in Supabase: SQL Editor -> paste -> Run. Safe to run again.
-- Until this has run, the website works as before (one new owner for everything when a member is removed).
--
-- What it adds
--   sales_enquiry_transfers    one row per transfer: who had the enquiry, who got it, when, and how it looked at that moment
--   sales_transfer_enquiries   moves the chosen enquiries to one salesperson, all or nothing
--   sales_release_member       removes a member / changes their role, but only when they own no enquiry any more
--   sales_former_threads       the enquiries a person used to own (for their read-only list)
--   owner guard (trigger)      an enquiry can never be created for, or given to, somebody who is not a salesperson of that company
-- Messages, quotations, files and every existing function stay as they are.

-- 1) Stop with a clear message, before changing anything, if the live tables are not what this file expects.
do $$
declare
    v_missing text;
begin
    select string_agg(x.t || '.' || x.c, ', ') into v_missing
      from (values
        ('rfq_enquiries', 'id'), ('rfq_enquiries', 'buyer_id'), ('rfq_enquiries', 'source'),
        ('rfq_enquiries', 'created_by_actor_id'), ('rfq_enquiries', 'created_by_actor_name'),
        ('team_members', 'id'), ('team_members', 'team_id'), ('team_members', 'user_id'), ('team_members', 'role'),
        ('teams', 'id'), ('teams', 'owner_id'),
        ('profiles', 'id'), ('profiles', 'name'), ('profiles', 'email'), ('profiles', 'phone'), ('profiles', 'deleted_at'),
        ('sales_thread_entries', 'enquiry_id'), ('sales_thread_entries', 'author_id'), ('sales_thread_entries', 'author_name'),
        ('sales_thread_entries', 'kind'), ('sales_thread_entries', 'body'), ('sales_thread_entries', 'created_at'),
        ('sales_thread_participants', 'enquiry_id'), ('sales_thread_participants', 'user_id'),
        ('sales_thread_participants', 'added_by'), ('sales_thread_participants', 'last_read_at'),
        ('sales_list_items', 'enquiry_id'), ('sales_list_items', 'list_id'), ('sales_list_items', 'owner_id'),
        ('sales_reminders', 'id'), ('sales_reminders', 'enquiry_id'), ('sales_reminders', 'remind_at'), ('sales_reminders', 'deleted_at'),
        ('sales_reminder_targets', 'reminder_id'), ('sales_reminder_targets', 'user_id'), ('sales_reminder_targets', 'sent_at')
      ) as x(t, c)
     where not exists (
        select 1 from information_schema.columns i
         where i.table_schema = 'public' and i.table_name = x.t and i.column_name = x.c);
    if v_missing is not null then
        raise exception 'Nothing was changed. These columns are missing in the live database: %', v_missing;
    end if;
end;
$$;

-- 2) The record of every transfer. A person's LATEST row for an enquiry decides how far back they can still read.
create table if not exists public.sales_enquiry_transfers (
    id             uuid primary key default gen_random_uuid(),
    batch_id       uuid not null,                -- the same for everything moved in one go
    enquiry_id     uuid not null references public.rfq_enquiries (id) on delete cascade,
    company_id     uuid not null,
    from_user      uuid,
    from_name      text,
    to_user        uuid not null,
    to_name        text,
    by_user        uuid,
    by_name        text,
    transferred_at timestamptz not null,
    snapshot       jsonb not null                -- the enquiry exactly as the previous owner last saw it
);
create index if not exists sales_enquiry_transfers_from_idx on public.sales_enquiry_transfers (from_user, company_id, transferred_at desc);
create index if not exists sales_enquiry_transfers_enquiry_idx on public.sales_enquiry_transfers (enquiry_id, transferred_at);

-- Only the backend (service role) may touch it.
alter table public.sales_enquiry_transfers enable row level security;
revoke all on public.sales_enquiry_transfers from anon, authenticated;
grant all on public.sales_enquiry_transfers to service_role;

-- A person's real name; "Salesperson" and similar role words are not names.
create or replace function public.sales_person_name(p_user uuid)
returns text
language sql
stable
set search_path = public
as $$
    select coalesce(
        (select coalesce(
                    case when lower(btrim(coalesce(p.name, ''))) in
                        ('', 'salesperson', 'sales person', 'sales', 'user', 'unnamed', 'unknown', 'team member')
                        then null else btrim(p.name) end,
                    nullif(p.email, ''), nullif(p.phone, ''))
           from profiles p where p.id = p_user),
        'Teammate');
$$;

-- 3) Owner guard. It locks the owner's membership row, so "a new enquiry arrives" and "the member is removed"
--    can never both succeed: whichever comes second sees the result of the first.
create or replace function public.sales_enquiry_owner_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
    perform 1
       from team_members m join teams t on t.id = m.team_id
      where m.user_id = new.created_by_actor_id and m.role = 'salesperson' and t.owner_id = new.buyer_id
        for share of m;
    if not found then
        raise exception 'OWNER_NOT_SALESPERSON';
    end if;
    return new;
end;
$$;

drop trigger if exists sales_enquiry_owner_guard_ins on public.rfq_enquiries;
create trigger sales_enquiry_owner_guard_ins
    before insert on public.rfq_enquiries
    for each row when (new.source = 'sales' and new.created_by_actor_id is not null)
    execute function public.sales_enquiry_owner_guard();

drop trigger if exists sales_enquiry_owner_guard_upd on public.rfq_enquiries;
create trigger sales_enquiry_owner_guard_upd
    before update of created_by_actor_id on public.rfq_enquiries
    for each row when (new.source = 'sales' and new.created_by_actor_id is distinct from old.created_by_actor_id)
    execute function public.sales_enquiry_owner_guard();

-- 4) The transfer. One transaction: everything below happens for all chosen enquiries, or nothing does.
--    p_ids + p_expected : the chosen enquiries and the owner the admin saw for each. One that changed hands meanwhile is skipped.
--    p_from             : instead of a list, everything this person owns.
create or replace function public.sales_transfer_enquiries(
    p_company uuid, p_to uuid, p_by uuid,
    p_ids uuid[] default null, p_expected uuid[] default null, p_from uuid default null)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
    v_batch   uuid := gen_random_uuid();
    v_at      timestamptz;
    v_to_name text;
    v_by_name text;
    v_ids     uuid[];
    v_moved   jsonb;
begin
    -- the new owner must be a salesperson of this company, and stays one until this is done
    perform 1
       from team_members m
       join teams t on t.id = m.team_id
       join profiles p on p.id = m.user_id and p.deleted_at is null
      where m.user_id = p_to and m.role = 'salesperson' and t.owner_id = p_company
        for share of m;
    if not found then
        raise exception 'TO_NOT_SALESPERSON';
    end if;

    -- lock the enquiries in a fixed order; a second admin waits here and then only gets what is still unchanged
    if p_from is not null then
        select array_agg(s.id) into v_ids from (
            select e.id from rfq_enquiries e
             where e.source = 'sales' and e.buyer_id = p_company
               and e.created_by_actor_id = p_from and p_from <> p_to
             order by e.id for update) s;
    else
        select array_agg(s.id) into v_ids from (
            select e.id
              from rfq_enquiries e
              join (select distinct on (u.id) u.id, u.expected
                      from unnest(p_ids, p_expected) as u(id, expected) order by u.id) w on w.id = e.id
             where e.source = 'sales' and e.buyer_id = p_company
               and e.created_by_actor_id is not distinct from w.expected
               and e.created_by_actor_id is distinct from p_to
             order by e.id for update of e) s;
    end if;
    if v_ids is null then
        return jsonb_build_object('moved', '[]'::jsonb);
    end if;

    v_at := clock_timestamp();   -- taken after the locks: this is the moment the previous owner can read up to
    v_to_name := sales_person_name(p_to);
    v_by_name := sales_person_name(p_by);

    insert into sales_enquiry_transfers
        (batch_id, enquiry_id, company_id, from_user, from_name, to_user, to_name, by_user, by_name, transferred_at, snapshot)
    select v_batch, e.id, p_company, e.created_by_actor_id,
           case when e.created_by_actor_id is null then null else sales_person_name(e.created_by_actor_id) end,
           p_to, v_to_name, p_by, v_by_name, v_at, to_jsonb(e)
      from rfq_enquiries e where e.id = any (v_ids);

    -- Very old entries have no author, which means "the owner". Name that person now, or they would seem to be the new owner's.
    update sales_thread_entries x
       set author_id = t.from_user, author_name = coalesce(nullif(x.author_name, ''), t.from_name)
      from sales_enquiry_transfers t
     where t.batch_id = v_batch and x.enquiry_id = t.enquiry_id and x.author_id is null and t.from_user is not null;

    update rfq_enquiries
       set created_by_actor_id = p_to, created_by_actor_name = v_to_name
     where id = any (v_ids);

    insert into sales_thread_entries (enquiry_id, author_id, author_name, kind, body, created_at)
    select t.enquiry_id, p_by, v_by_name, 'system',
           case when t.from_user is null then 'Ownership transferred to ' || v_to_name || ' by ' || v_by_name
                else 'Ownership transferred from ' || t.from_name || ' to ' || v_to_name || ' by ' || v_by_name end,
           v_at
      from sales_enquiry_transfers t where t.batch_id = v_batch;

    -- The previous owner leaves the chat (they keep the read-only view); adding them again later gives full access.
    delete from sales_thread_participants p
     using sales_enquiry_transfers t
     where t.batch_id = v_batch and p.enquiry_id = t.enquiry_id and p.user_id = t.from_user;

    -- The new owner starts with the old messages marked as read, so there is no flood of unread alerts.
    insert into sales_thread_participants (enquiry_id, user_id, added_by, last_read_at)
    select i.id, p_to, p_by, v_at from unnest(v_ids) as i(id)
     where not exists (select 1 from sales_thread_participants p where p.enquiry_id = i.id and p.user_id = p_to);

    -- The company's list tags follow the owner (only the owner can change them).
    update sales_list_items l set owner_id = p_to
     where l.enquiry_id = any (v_ids) and l.owner_id is distinct from p_to
       and not exists (select 1 from sales_list_items o
                        where o.enquiry_id = l.enquiry_id and o.list_id = l.list_id and o.owner_id = p_to);

    -- Follow-ups still to come also remind the new owner. The reminder itself and who set it do not change.
    insert into sales_reminder_targets (reminder_id, user_id)
    select r.id, p_to
      from sales_reminders r
      join sales_enquiry_transfers t on t.batch_id = v_batch and t.enquiry_id = r.enquiry_id
      join sales_reminder_targets g on g.reminder_id = r.id and g.user_id = t.from_user and g.sent_at is null
     where r.deleted_at is null and r.remind_at > now()
       and not exists (select 1 from sales_reminder_targets o where o.reminder_id = r.id and o.user_id = p_to);

    select jsonb_agg(jsonb_build_object(
               'id', t.enquiry_id, 'from', t.from_user, 'from_name', t.from_name,
               'customer', coalesce(nullif(t.snapshot ->> 'customer_name', ''), t.snapshot ->> 'customer_gstin', 'Customer'))
               order by t.enquiry_id)
      into v_moved
      from sales_enquiry_transfers t where t.batch_id = v_batch;

    return jsonb_build_object('moved', v_moved, 'at', v_at, 'to_name', v_to_name, 'by_name', v_by_name);
end;
$$;

-- 5) Removing a member (p_role null) or changing their role, only when no enquiry is left with them.
--    Answers { status: 'ok' | 'owned' | 'missing', count }.
create or replace function public.sales_release_member(p_company uuid, p_team uuid, p_user uuid, p_role text default null)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
    v_member uuid;
    v_count  integer;
begin
    select m.id into v_member from team_members m where m.team_id = p_team and m.user_id = p_user for update;
    if v_member is null then
        return jsonb_build_object('status', 'missing', 'count', 0);
    end if;

    -- a separate statement on purpose: it also sees an enquiry that was being created while we waited for the lock
    select count(*) into v_count from rfq_enquiries e
     where e.source = 'sales' and e.buyer_id = p_company and e.created_by_actor_id = p_user;
    if v_count > 0 and p_role is distinct from 'salesperson' then
        return jsonb_build_object('status', 'owned', 'count', v_count);
    end if;

    if p_role is null then
        delete from sales_thread_participants p
         using rfq_enquiries e
         where e.id = p.enquiry_id and e.buyer_id = p_company and p.user_id = p_user;
        delete from team_members where id = v_member;
    else
        update team_members set role = p_role where id = v_member;
    end if;
    return jsonb_build_object('status', 'ok', 'count', 0);
end;
$$;

-- 6) The enquiries somebody used to own and is not part of any more, as they were at the transfer. Newest transfer first.
create or replace function public.sales_former_threads(
    p_user uuid, p_company uuid, p_words text[] default null, p_limit integer default 15, p_offset integer default 0)
returns table (n_enquiry_id uuid, n_at timestamptz, n_to_name text, n_by_name text, n_snapshot jsonb, n_total bigint)
language sql
stable
set search_path = public
as $$
    with mine as (
        select distinct on (t.enquiry_id) t.enquiry_id, t.transferred_at, t.to_name, t.by_name, t.snapshot
          from sales_enquiry_transfers t
          join rfq_enquiries e on e.id = t.enquiry_id and e.source = 'sales' and e.buyer_id = p_company
         where t.from_user = p_user and t.company_id = p_company
           and e.created_by_actor_id is distinct from p_user
           and not exists (select 1 from sales_thread_participants p where p.enquiry_id = t.enquiry_id and p.user_id = p_user)
         order by t.enquiry_id, t.transferred_at desc
    )
    select m.enquiry_id, m.transferred_at, m.to_name, m.by_name, m.snapshot, count(*) over ()
      from mine m
     where not exists (
        select 1 from unnest(coalesce(p_words, '{}'::text[])) as w(word)
         where concat_ws(' ', m.snapshot ->> 'customer_name', m.snapshot ->> 'customer_gstin', m.snapshot ->> 'customer_phone',
                         m.snapshot ->> 'customer_email', m.snapshot ->> 'customer_contacts', m.snapshot ->> 'customer_city',
                         m.snapshot ->> 'product_name') not ilike '%' || w.word || '%')
     order by m.transferred_at desc, m.enquiry_id
     limit least(greatest(p_limit, 1), 100) offset greatest(p_offset, 0);
$$;

revoke all on function public.sales_person_name(uuid) from public, anon, authenticated;
revoke all on function public.sales_transfer_enquiries(uuid, uuid, uuid, uuid[], uuid[], uuid) from public, anon, authenticated;
revoke all on function public.sales_release_member(uuid, uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.sales_former_threads(uuid, uuid, text[], integer, integer) from public, anon, authenticated;
grant execute on function public.sales_person_name(uuid) to service_role;
grant execute on function public.sales_transfer_enquiries(uuid, uuid, uuid, uuid[], uuid[], uuid) to service_role;
grant execute on function public.sales_release_member(uuid, uuid, uuid, text) to service_role;
grant execute on function public.sales_former_threads(uuid, uuid, text[], integer, integer) to service_role;

notify pgrst, 'reload schema';
