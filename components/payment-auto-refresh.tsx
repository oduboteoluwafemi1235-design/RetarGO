'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

export default function PaymentAutoRefresh({ active }: { active: boolean }) {
  const router = useRouter();
  const checkCount = useRef(0);
  const [finished, setFinished] = useState(false);

  useEffect(() => {
    if (!active) {
      setFinished(false);
      return;
    }

    checkCount.current = 0;
    setFinished(false);

    const timer = window.setInterval(() => {
      checkCount.current += 1;
      router.refresh();

      if (checkCount.current >= 12) {
        window.clearInterval(timer);
        setFinished(true);
      }
    }, 5000);

    return () => window.clearInterval(timer);
  }, [active, router]);

  if (!active) return null;

  return (
    <p className="mt-2 text-sm text-slate-600 dark:text-slate-300">
      {finished
        ? 'Still waiting for confirmation. Check View orders in a few minutes.'
        : 'Checking your payment... this page updates by itself.'}
    </p>
  );
}
