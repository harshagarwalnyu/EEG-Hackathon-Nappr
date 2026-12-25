// Prioritized NYC demand centers (public landmarks). Location is a demand proxy, not measured demand.
import type { Market } from '../../types/domain';
import { haversineKm } from './normalize';

export interface DemandCenter {
  name: string;
  market: Exclude<Market, 'other_nyc'>;
  lat: number;
  lng: number;
  radiusKm: number; // inside = in this market and "near the demand center"
}
export const DEMAND_CENTERS: DemandCenter[] = [
  { name: 'Times Square', market: 'midtown', lat: 40.758, lng: -73.9855, radiusKm: 1.2 },
  { name: 'Grand Central Terminal', market: 'midtown', lat: 40.7527, lng: -73.9772, radiusKm: 1.2 },
  { name: 'Penn Station', market: 'penn_station', lat: 40.7506, lng: -73.9935, radiusKm: 0.6 },
  { name: 'Wall Street', market: 'financial_district', lat: 40.7069, lng: -74.0113, radiusKm: 1.2 },
  { name: 'World Trade Center', market: 'financial_district', lat: 40.7127, lng: -74.0134, radiusKm: 1.0 },
  { name: 'JFK Airport', market: 'jfk', lat: 40.6413, lng: -73.7781, radiusKm: 6 },
  { name: 'LaGuardia Airport', market: 'laguardia', lat: 40.7769, lng: -73.874, radiusKm: 4 },
];

/** Closest demand center whose radius contains the point, else the closest overall (withinRadius=false). */
export function nearestDemandCenter(lat: number, lng: number): { center: DemandCenter; distanceKm: number; withinRadius: boolean } {
  const ranked = DEMAND_CENTERS.map((center) => ({ center, distanceKm: haversineKm(lat, lng, center.lat, center.lng) }))
    .map((r) => ({ ...r, withinRadius: r.distanceKm <= r.center.radiusKm }))
    .sort((a, b) => Number(b.withinRadius) - Number(a.withinRadius) || a.distanceKm - b.distanceKm);
  return ranked[0];
}

export function assignMarket(lat: number, lng: number): Market {
  const n = nearestDemandCenter(lat, lng);
  return n.withinRadius ? n.center.market : 'other_nyc';
}
