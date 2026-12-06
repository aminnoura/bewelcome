import * as Location from 'expo-location';

export interface Position {
  lat: number;
  lng: number;
}

/** Why there is no position, in words for the member. */
export class LocationError extends Error {}

const FRESH_FIX_MS = 60_000;
const FALLBACK_FIX_MS = 5 * 60_000;
const FIX_TIMEOUT_MS = 10_000;

const toPosition = (l: Location.LocationObject): Position => ({ lat: l.coords.latitude, lng: l.coords.longitude });

/**
 * The device's position, for Nearby (foreground only; asks for permission the first time).
 * A fix from the last minute is reused; otherwise a new one, given 10 seconds, falling back to
 * one up to 5 minutes old (slow GPS, the browser's emulated sensors).
 */
export async function getCurrentPosition(): Promise<Position> {
  const permission = await Location.requestForegroundPermissionsAsync();
  if (!permission.granted) {
    throw new LocationError(
      permission.canAskAgain
        ? 'Nearby needs your location to show who is around.'
        : 'Location is turned off for BeWelcome. Allow it in your device settings to use Nearby.'
    );
  }
  const recent = await Location.getLastKnownPositionAsync({ maxAge: FRESH_FIX_MS }).catch(() => null);
  if (recent) return toPosition(recent);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), FIX_TIMEOUT_MS);
  });
  try {
    const fix = await Promise.race([Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }), timeout]).catch(() => null);
    if (fix) return toPosition(fix);
  } finally {
    clearTimeout(timer);
  }
  const older = await Location.getLastKnownPositionAsync({ maxAge: FALLBACK_FIX_MS }).catch(() => null);
  if (older) return toPosition(older);
  throw new LocationError("Couldn't find your location. Check that location services are on and try again.");
}
