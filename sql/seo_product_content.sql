-- Product details, search words and Google texts, filled in batches on the admin page "Product SEO".
-- Run once in Supabase: SQL Editor -> paste -> Run. Safe to run again: it never changes a product by itself.
-- Until this has run, the admin page asks for this file and the website works as before.

-- Suggestions that wait for review (draft), and the Google texts and search words that are in use (live).
-- The title, description, specifications and category themselves stay where they are: on the product.
create table if not exists public.seo_product_content (
    product_id   uuid primary key references public.hs_generic_product_brands(id) on delete cascade,
    draft        jsonb,
    live         jsonb,
    published_at timestamptz,
    updated_by   text,
    updated_at   timestamptz not null default now()
);

-- One row per press of "Publish".
create table if not exists public.seo_product_batches (
    id         uuid primary key default gen_random_uuid(),
    actor      text,
    created_at timestamptz not null default now(),
    new_nodes  jsonb not null default '{"category":[],"subcategory":[],"type":[]}'::jsonb  -- categories this batch added
);

-- What every product was before and after. This is what Undo and Redo use.
create table if not exists public.seo_product_changes (
    id         bigint generated always as identity primary key,
    batch_id   uuid not null references public.seo_product_batches(id) on delete cascade,
    product_id uuid not null references public.hs_generic_product_brands(id) on delete cascade,
    before     jsonb not null,
    after      jsonb not null,
    undone     boolean not null default false,
    changed_at timestamptz not null default now(),
    changed_by text
);
create index if not exists seo_product_changes_batch_idx on public.seo_product_changes (batch_id);
create index if not exists seo_product_changes_product_idx on public.seo_product_changes (product_id, id desc);

-- Only the backend (service role) may touch these.
alter table public.seo_product_content enable row level security;
alter table public.seo_product_batches enable row level security;
alter table public.seo_product_changes enable row level security;
revoke all on public.seo_product_content, public.seo_product_batches, public.seo_product_changes from anon, authenticated;
grant all on public.seo_product_content, public.seo_product_batches, public.seo_product_changes to service_role;

-- Everything this module can change about one product.
create or replace function public.seo_product_state(p_id uuid) returns jsonb
language sql stable set search_path = public as $$
    select jsonb_build_object(
        'name', p.name, 'description', p.description, 'specifications', coalesce(p.specifications, '[]'::jsonb),
        'manufacturer', p.manufacturer, 'model_no', p.model_no, 'grade_variant', p.grade_variant,
        'generic_product_id', p.generic_product_id,
        'seo', (select c.live from seo_product_content c where c.product_id = p.id))
    from hs_generic_product_brands p where p.id = p_id and p.deleted_at is null;
$$;

create or replace function public.seo_product_states(p_ids uuid[]) returns jsonb
language sql stable set search_path = public as $$
    select coalesce(jsonb_object_agg(i::text, seo_product_state(i)) filter (where seo_product_state(i) is not null), '{}'::jsonb) from unnest(p_ids) i;
$$;

create or replace function public.seo_product_write(p_id uuid, p_state jsonb, p_actor text) returns void
language plpgsql set search_path = public as $$
begin
    update hs_generic_product_brands set
        name = p_state->>'name',
        description = p_state->>'description',
        specifications = coalesce(nullif(p_state->'specifications', 'null'::jsonb), '[]'::jsonb),
        manufacturer = p_state->>'manufacturer',
        model_no = p_state->>'model_no',
        grade_variant = p_state->>'grade_variant',
        generic_product_id = (p_state->>'generic_product_id')::uuid
    where id = p_id;
    insert into seo_product_content (product_id, live, published_at, updated_by, updated_at)
    values (p_id, nullif(p_state->'seo', 'null'::jsonb), now(), p_actor, now())
    on conflict (product_id) do update set live = excluded.live, updated_by = excluded.updated_by, updated_at = now(),
        published_at = case when excluded.live is null then null else now() end;
end $$;

-- Finds category > subcategory > product type by name, and adds what is missing. Returns the id of the product type.
create or replace function public.seo_product_type_id(p_path jsonb, p_batch uuid) returns uuid
language plpgsql set search_path = public as $$
declare
    v_parent uuid;
    v_id uuid;
    v_slug text;
begin
    select id into v_id from hs_categories
        where lower(btrim(name)) = lower(btrim(p_path->>'category')) and deleted_at is null and review_status = 'approved' limit 1;
    if v_id is null then
        v_slug := p_path->>'category_slug';
        if exists (select 1 from hs_categories where slug = v_slug) then v_slug := v_slug || '-' || left(gen_random_uuid()::text, 6); end if;
        insert into hs_categories (name, slug, is_ai_generated, review_status) values (btrim(p_path->>'category'), v_slug, true, 'approved') returning id into v_id;
        update seo_product_batches set new_nodes = jsonb_set(new_nodes, '{category}', (new_nodes->'category') || to_jsonb(v_id::text)) where id = p_batch;
    end if;
    v_parent := v_id; v_id := null;

    select id into v_id from hs_subcategories
        where category_id = v_parent and lower(btrim(name)) = lower(btrim(p_path->>'subcategory')) and deleted_at is null and review_status = 'approved' limit 1;
    if v_id is null then
        v_slug := p_path->>'subcategory_slug';
        if exists (select 1 from hs_subcategories where category_id = v_parent and slug = v_slug) then v_slug := v_slug || '-' || left(gen_random_uuid()::text, 6); end if;
        insert into hs_subcategories (category_id, name, slug, is_ai_generated, review_status) values (v_parent, btrim(p_path->>'subcategory'), v_slug, true, 'approved') returning id into v_id;
        update seo_product_batches set new_nodes = jsonb_set(new_nodes, '{subcategory}', (new_nodes->'subcategory') || to_jsonb(v_id::text)) where id = p_batch;
    end if;
    v_parent := v_id; v_id := null;

    select id into v_id from hs_generic_products
        where subcategory_id = v_parent and lower(btrim(name)) = lower(btrim(p_path->>'type')) and deleted_at is null and review_status = 'approved' limit 1;
    if v_id is null then
        v_slug := p_path->>'type_slug';
        if exists (select 1 from hs_generic_products where subcategory_id = v_parent and slug = v_slug) then v_slug := v_slug || '-' || left(gen_random_uuid()::text, 6); end if;
        insert into hs_generic_products (subcategory_id, name, slug, is_ai_generated, review_status) values (v_parent, btrim(p_path->>'type'), v_slug, true, 'approved') returning id into v_id;
        update seo_product_batches set new_nodes = jsonb_set(new_nodes, '{type}', (new_nodes->'type') || to_jsonb(v_id::text)) where id = p_batch;
    end if;
    return v_id;
end $$;

-- Publishes a batch. p_items: [{ id, set: { name?, description?, ... , seo? }, path?: { category, subcategory, type, ..._slug }, seen: <state shown in the review> }]
-- A product that changed since it was reviewed, or would become a double, is skipped with a reason; the others go through.
create or replace function public.seo_products_publish(p_items jsonb, p_actor text) returns jsonb
language plpgsql set search_path = public as $$
declare
    v_batch uuid;
    v_item jsonb;
    v_id uuid;
    v_before jsonb;
    v_after jsonb;
    v_done jsonb := '[]'::jsonb;
    v_skipped jsonb := '[]'::jsonb;
begin
    insert into seo_product_batches (actor) values (p_actor) returning id into v_batch;
    for v_item in select * from jsonb_array_elements(p_items) loop
        v_id := (v_item->>'id')::uuid;
        begin
            perform 1 from hs_generic_product_brands where id = v_id and deleted_at is null for update;
            v_before := seo_product_state(v_id);
            if v_before is null then
                v_skipped := v_skipped || jsonb_build_object('id', v_id, 'reason', 'This product was deleted.');
                continue;
            end if;
            if (v_item ? 'seen') and v_before is distinct from v_item->'seen' then
                v_skipped := v_skipped || jsonb_build_object('id', v_id, 'reason', 'This product was changed after the suggestion was made. Open it and check again.');
                continue;
            end if;
            v_after := v_before || (v_item->'set');
            if v_item ? 'path' then
                v_after := v_after || jsonb_build_object('generic_product_id', seo_product_type_id(v_item->'path', v_batch));
            end if;
            perform seo_product_write(v_id, v_after, p_actor);
            update seo_product_content set draft = null where product_id = v_id;
            insert into seo_product_changes (batch_id, product_id, before, after, changed_by) values (v_batch, v_id, v_before, seo_product_state(v_id), p_actor);
            v_done := v_done || to_jsonb(v_id::text);
        exception when unique_violation then
            v_skipped := v_skipped || jsonb_build_object('id', v_id, 'reason', 'Another product of this brand already has this title in this product type.');
        end;
    end loop;
    if jsonb_array_length(v_done) = 0 then
        delete from seo_product_batches where id = v_batch;
        v_batch := null;
    end if;
    return jsonb_build_object('batch', v_batch, 'done', v_done, 'skipped', v_skipped);
end $$;

-- Undo (p_undo = true) or redo a batch, or one product of it. A product that was changed again later is left alone, with a reason.
create or replace function public.seo_products_undo(p_batch uuid, p_undo boolean, p_product uuid, p_actor text) returns jsonb
language plpgsql set search_path = public as $$
declare
    c record;
    v_nodes jsonb;
    v_done jsonb := '[]'::jsonb;
    v_skipped jsonb := '[]'::jsonb;
begin
    select new_nodes into v_nodes from seo_product_batches where id = p_batch for update;
    if v_nodes is null then return jsonb_build_object('done', v_done, 'skipped', v_skipped, 'missing', true); end if;

    if not p_undo then -- the categories of this batch are needed again
        update hs_categories set deleted_at = null where id in (select x::uuid from jsonb_array_elements_text(v_nodes->'category') x);
        update hs_subcategories set deleted_at = null where id in (select x::uuid from jsonb_array_elements_text(v_nodes->'subcategory') x);
        update hs_generic_products set deleted_at = null where id in (select x::uuid from jsonb_array_elements_text(v_nodes->'type') x);
    end if;

    for c in select * from seo_product_changes
             where batch_id = p_batch and undone = (not p_undo) and (p_product is null or product_id = p_product) order by id for update loop
        begin
            perform 1 from hs_generic_product_brands where id = c.product_id for update;
            if seo_product_state(c.product_id) is distinct from (case when p_undo then c.after else c.before end) then
                v_skipped := v_skipped || jsonb_build_object('id', c.product_id, 'reason', 'This product was changed again later. Undo that later change first.');
                continue;
            end if;
            perform seo_product_write(c.product_id, case when p_undo then c.before else c.after end, p_actor);
            update seo_product_changes set undone = p_undo, changed_at = now(), changed_by = p_actor where id = c.id;
            v_done := v_done || to_jsonb(c.product_id::text);
        exception when unique_violation then
            v_skipped := v_skipped || jsonb_build_object('id', c.product_id, 'reason', 'Another product of this brand now has this title.');
        end;
    end loop;

    -- Categories this batch added and nobody uses now must not stay behind empty.
    update hs_generic_products t set deleted_at = now()
        where t.id in (select x::uuid from jsonb_array_elements_text(v_nodes->'type') x) and t.deleted_at is null
          and not exists (select 1 from hs_generic_product_brands p where p.generic_product_id = t.id and p.deleted_at is null);
    update hs_subcategories s set deleted_at = now()
        where s.id in (select x::uuid from jsonb_array_elements_text(v_nodes->'subcategory') x) and s.deleted_at is null
          and not exists (select 1 from hs_generic_products t where t.subcategory_id = s.id and t.deleted_at is null);
    update hs_categories k set deleted_at = now()
        where k.id in (select x::uuid from jsonb_array_elements_text(v_nodes->'category') x) and k.deleted_at is null
          and not exists (select 1 from hs_subcategories s where s.category_id = k.id and s.deleted_at is null);

    return jsonb_build_object('done', v_done, 'skipped', v_skipped);
end $$;

revoke all on function public.seo_product_state(uuid), public.seo_product_states(uuid[]), public.seo_product_write(uuid, jsonb, text), public.seo_product_type_id(jsonb, uuid),
    public.seo_products_publish(jsonb, text), public.seo_products_undo(uuid, boolean, uuid, text) from public, anon, authenticated;
grant execute on function public.seo_product_state(uuid), public.seo_product_states(uuid[]), public.seo_product_write(uuid, jsonb, text), public.seo_product_type_id(jsonb, uuid),
    public.seo_products_publish(jsonb, text), public.seo_products_undo(uuid, boolean, uuid, text) to service_role;
