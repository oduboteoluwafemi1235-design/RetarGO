-- Restore cancelled order quantities to the buyer's cart exactly once.
create or replace function public.cancel_unpaid_order(p_order_number text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders%rowtype;
  v_item record;
  v_cart_id bigint;
begin
  select * into v_order
  from public.orders
  where order_number = p_order_number
  for update;

  if not found then
    return false;
  end if;

  if auth.uid() is distinct from v_order.buyer_id
     and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Not allowed to cancel this order.';
  end if;

  if v_order.status <> 'pending' then
    return false;
  end if;

  if exists (select 1 from public.payments p where p.order_id = v_order.id) then
    return false;
  end if;

  -- Serialize cart restoration for this buyer when no product row exists yet.
  perform pg_advisory_xact_lock(hashtextextended(v_order.buyer_id::text, 0));

  update public.products pr
  set stock_quantity = coalesce(pr.stock_quantity, pr.quantity, 0) + oi.qty,
      quantity = coalesce(pr.stock_quantity, pr.quantity, 0) + oi.qty,
      status = case when pr.status = 'sold' then 'active' else pr.status end
  from (
    select product_id, sum(quantity) as qty
    from public.order_items
    where order_id = v_order.id
    group by product_id
  ) oi
  where pr.id = oi.product_id
    and coalesce(pr.track_inventory, true);

  -- Merge each existing product into one cart row; missing products are skipped.
  for v_item in
    select oi.product_id, sum(oi.quantity) as quantity
    from public.order_items oi
    join public.products pr on pr.id = oi.product_id
    where oi.order_id = v_order.id
    group by oi.product_id
  loop
    select c.id into v_cart_id
    from public.cart c
    where c.user_id = v_order.buyer_id
      and c.product_id = v_item.product_id
    order by c.id
    limit 1
    for update;

    if found then
      update public.cart
      set quantity = quantity + v_item.quantity
      where id = v_cart_id;
    else
      insert into public.cart (user_id, product_id, quantity)
      values (v_order.buyer_id, v_item.product_id, v_item.quantity);
    end if;
  end loop;

  update public.orders set status = 'cancelled' where id = v_order.id;

  return true;
end;
$$;

revoke execute on function public.cancel_unpaid_order(text) from public, anon;
grant execute on function public.cancel_unpaid_order(text) to authenticated;

-- A definitively failed payment follows the same one-time cart restoration.
create or replace function public.cancel_order_after_failed_payment(p_order_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders%rowtype;
  v_item record;
  v_cart_id bigint;
begin
  select * into v_order from public.orders where id = p_order_id for update;

  if not found then
    return false;
  end if;

  if v_order.status <> 'pending' then
    return false;
  end if;

  -- Serialize cart restoration for this buyer when no product row exists yet.
  perform pg_advisory_xact_lock(hashtextextended(v_order.buyer_id::text, 0));

  update public.products pr
  set stock_quantity = coalesce(pr.stock_quantity, pr.quantity, 0) + oi.qty,
      quantity = coalesce(pr.stock_quantity, pr.quantity, 0) + oi.qty,
      status = case when pr.status = 'sold' then 'active' else pr.status end
  from (
    select product_id, sum(quantity) as qty
    from public.order_items
    where order_id = v_order.id
    group by product_id
  ) oi
  where pr.id = oi.product_id
    and coalesce(pr.track_inventory, true);

  -- Merge each existing product into one cart row; missing products are skipped.
  for v_item in
    select oi.product_id, sum(oi.quantity) as quantity
    from public.order_items oi
    join public.products pr on pr.id = oi.product_id
    where oi.order_id = v_order.id
    group by oi.product_id
  loop
    select c.id into v_cart_id
    from public.cart c
    where c.user_id = v_order.buyer_id
      and c.product_id = v_item.product_id
    order by c.id
    limit 1
    for update;

    if found then
      update public.cart
      set quantity = quantity + v_item.quantity
      where id = v_cart_id;
    else
      insert into public.cart (user_id, product_id, quantity)
      values (v_order.buyer_id, v_item.product_id, v_item.quantity);
    end if;
  end loop;

  update public.orders set status = 'cancelled' where id = v_order.id;

  return true;
end;
$$;

revoke execute on function public.cancel_order_after_failed_payment(uuid) from public, anon, authenticated;
grant execute on function public.cancel_order_after_failed_payment(uuid) to service_role;
