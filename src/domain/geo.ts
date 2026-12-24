const EARTH_KM = 6371.0088;
const radians = (degrees: number) => degrees * Math.PI / 180;

export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const dLat = radians(b.lat - a.lat);
  const dLng = radians(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function etaMinutes(
  rider: { lat: number; lng: number },
  restaurant: { lat: number; lng: number },
  customer: { lat: number; lng: number },
  pickedUp: boolean
): number {
  const straightLineKm = pickedUp
    ? distanceKm(rider, customer)
    : distanceKm(rider, restaurant) + distanceKm(restaurant, customer);
  // City-road detour factor (1.3) and a conservative 18 km/h average speed.
  return Math.max(1, Math.ceil(straightLineKm * 1.3 / 18 * 60));
}
