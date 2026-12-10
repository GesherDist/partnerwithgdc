'use client';

/**
 * Order series list for client components (dropdowns, tabs, cost lists).
 * One fetch per page load, shared by every component; starts with the old
 * fixed list (same as the seeded table) so nothing flashes empty.
 * Settings calls refreshOrderSeries() after a change.
 */

import { useEffect, useState } from 'react';
import { listOrderSeries } from '../actions';
import { DEFAULT_ORDER_SERIES, type OrderSeriesItem } from '../types';

let cache: OrderSeriesItem[] | null = null;
let inFlight: Promise<OrderSeriesItem[]> | null = null;
const listeners = new Set<(list: OrderSeriesItem[]) => void>();

function load(): Promise<OrderSeriesItem[]> {
  if (!inFlight) {
    inFlight = listOrderSeries()
      .then((result) => {
        if (result.success) {
          cache = result.data;
          listeners.forEach((notify) => notify(result.data));
          return result.data;
        }
        return cache ?? DEFAULT_ORDER_SERIES;
      })
      .catch(() => cache ?? DEFAULT_ORDER_SERIES)
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}

/** Reload the list everywhere (after Settings > Order Series changes) */
export function refreshOrderSeries(): Promise<OrderSeriesItem[]> {
  cache = null;
  return load();
}

/** All order series (active and inactive) in display order */
export function useOrderSeries(): OrderSeriesItem[] {
  const [list, setList] = useState<OrderSeriesItem[]>(cache ?? DEFAULT_ORDER_SERIES);

  useEffect(() => {
    listeners.add(setList);
    if (cache) {
      setList(cache);
    } else {
      void load();
    }
    return () => {
      listeners.delete(setList);
    };
  }, []);

  return list;
}
