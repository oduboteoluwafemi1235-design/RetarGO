import { timingSafeEqual } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { applyVerifiedPayment } from '@/lib/payments/payments.server';
import { verifyProviderPayment } from '@/lib/payments/providers.server';

export async function POST(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: 'not configured' }, { status: 500 });
  }

  const authorization = request.headers.get('authorization');
  const expected = `Bearer ${secret}`;
  const authorizationBuffer = Buffer.from(authorization ?? '');
  const expectedBuffer = Buffer.from(expected);
  const authorized = authorizationBuffer.length === expectedBuffer.length
    && timingSafeEqual(authorizationBuffer, expectedBuffer);

  if (!authorized) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const minutesValue = Number(new URL(request.url).searchParams.get('minutes') ?? 30);
  let minutes = Number.isFinite(minutesValue) && minutesValue >= 0 ? minutesValue : 30;
  if (process.env.NODE_ENV === 'production' && minutes < 10) minutes = 10;
  const cutoff = new Date(Date.now() - minutes * 60 * 1000).toISOString();

  const counts = {
    checked: 0,
    paid: 0,
    cancelled: 0,
    left_pending: 0,
    errors: 0,
  };
  const limit = 25;
  const admin = createAdminClient();

  // Check old pending/cancelled payments for pending orders first.
  const { data: payments, error: paymentsError } = await (admin as any)
    .from('payments')
    .select('id, order_id, provider, provider_reference, orders!inner(status)')
    .in('status', ['pending', 'cancelled'])
    .eq('orders.status', 'pending')
    .lt('created_at', cutoff)
    .order('created_at', { ascending: true })
    .limit(limit);

  if (paymentsError) {
    console.error('Could not list payments for expiry:', paymentsError.message);
    counts.errors += 1;
  }

  for (const payment of payments ?? []) {
    if (counts.checked >= limit) break;

    try {
      const { data: order, error: orderError } = await (admin as any)
        .from('orders')
        .select('status')
        .eq('id', payment.order_id)
        .maybeSingle();

      if (orderError) throw orderError;
      if (!order || order.status !== 'pending') continue;

      counts.checked += 1;
      const verification = await verifyProviderPayment(payment.provider, payment.provider_reference);

      if (verification.status === 'successful') {
        await applyVerifiedPayment({
          reference: payment.provider_reference,
          provider: payment.provider,
          verification,
          eventType: 'cron.expire',
          payload: { source: 'expire-orders-cron' },
        });

        const { data: updatedPayment, error: updatedPaymentError } = await (admin as any)
          .from('payments')
          .select('status')
          .eq('id', payment.id)
          .maybeSingle();
        if (updatedPaymentError) throw updatedPaymentError;
        if (updatedPayment?.status === 'successful') counts.paid += 1;
      } else if (verification.status === 'failed') {
        await applyVerifiedPayment({
          reference: payment.provider_reference,
          provider: payment.provider,
          verification,
          eventType: 'cron.expire',
          payload: { source: 'expire-orders-cron' },
        });
        counts.cancelled += 1;
      } else if (verification.status === 'cancelled') {
        await applyVerifiedPayment({
          reference: payment.provider_reference,
          provider: payment.provider,
          verification,
          eventType: 'cron.expire',
          payload: { source: 'expire-orders-cron' },
        });

        const { error: cancelError } = await (admin as any).rpc('cancel_order_after_failed_payment', {
          p_order_id: payment.order_id,
        });
        if (cancelError) throw cancelError;
        counts.cancelled += 1;
      } else {
        counts.left_pending += 1;
      }
    } catch (error) {
      counts.errors += 1;
      console.error('Payment expiry item failed:', error instanceof Error ? error.message : 'Unknown error');
    }
  }

  // Cancel old pending orders that have no payment row at all.
  if (counts.checked < limit) {
    const remaining = limit - counts.checked;
    const { data: orders, error: ordersError } = await (admin as any)
      .from('orders')
      .select('id')
      .eq('status', 'pending')
      .lt('created_at', cutoff)
      .limit(remaining);

    if (ordersError) {
      console.error('Could not list orders for expiry:', ordersError.message);
      counts.errors += 1;
    }

    for (const order of orders ?? []) {
      if (counts.checked >= limit) break;

      try {
        const { data: existingPayment, error: paymentLookupError } = await (admin as any)
          .from('payments')
          .select('id')
          .eq('order_id', order.id)
          .limit(1)
          .maybeSingle();

        if (paymentLookupError) throw paymentLookupError;
        if (existingPayment) continue;

        counts.checked += 1;
        const { error: cancelError } = await (admin as any).rpc('cancel_order_after_failed_payment', {
          p_order_id: order.id,
        });
        if (cancelError) throw cancelError;
        counts.cancelled += 1;
      } catch (error) {
        counts.errors += 1;
        console.error('Order expiry item failed:', error instanceof Error ? error.message : 'Unknown error');
      }
    }
  }

  return NextResponse.json(counts);
}
