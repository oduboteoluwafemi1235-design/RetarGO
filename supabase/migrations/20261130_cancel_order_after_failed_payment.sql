-- Cancels a still-pending order after its payment definitively failed, and
-- gives the stock back. Server (service_role) only. Safe to call twice.
create or replace function public.cancel_order_after_failed_payment(p_order_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders%rowtype;
begin
  select * into v_order from public.orders where id = p_order_id for update;

  if not found then
    return false;
  end if;

  if v_order.status <> 'pending' then
    return false;
  end if;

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

  update public.orders set status = 'cancelled' where id = v_order.id;

  return true;
end;
$$;

revoke execute on function public.cancel_order_after_failed_payment(uuid) from public, anon, authenticated;
grant execute on function public.cancel_order_after_failed_payment(uuid) to service_role;
