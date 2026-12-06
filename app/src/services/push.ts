import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import Constants from 'expo-constants';
import { registerPushDevice, unregisterPushDevice } from '../api/bewelcomeApi';

/**
 * Push notifications on the phone: the app registers its Expo push token with the server
 * (registerPushDevice), which pushes new messages, hosting requests and posts in followed forum
 * threads to it. Each push carries the rox page it is about (`url`), which the app opens.
 *
 * Needs a development or release build (Expo Go has no remote pushes) with an EAS project id
 * (`extra.eas.projectId` in app.json, set by `eas init`). Not on the web.
 */
const TOKEN_KEY = 'bw.push.token';

export const pushSupported = Platform.OS !== 'web';

if (pushSupported) {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldPlaySound: false,
      shouldSetBadge: false,
      shouldShowBanner: true,
      shouldShowList: true,
    }),
  });
}

/** Whether this phone is registered (the member turned pushes on). */
export async function isPushEnabled(): Promise<boolean> {
  return pushSupported && !!(await AsyncStorage.getItem(TOKEN_KEY));
}

/** Asks for permission and registers the phone. Resolves to an error message, or null. */
export async function enablePush(): Promise<string | null> {
  if (!pushSupported) return 'Push notifications work in the phone app only.';
  if (!Device.isDevice) return 'Push notifications need a real phone, not a simulator.';
  if (Platform.OS === 'android') {
    // Android 13+ asks for permission only once a channel exists
    await Notifications.setNotificationChannelAsync('default', {
      name: 'BeWelcome',
      importance: Notifications.AndroidImportance.HIGH,
    });
  }
  let permission = await Notifications.getPermissionsAsync();
  if (!permission.granted && permission.canAskAgain) permission = await Notifications.requestPermissionsAsync();
  const iosAllowed =
    permission.ios?.status === Notifications.IosAuthorizationStatus.AUTHORIZED ||
    permission.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL;
  if (!permission.granted && !iosAllowed) return 'Allow notifications for BeWelcome in your phone settings first.';

  const projectId = Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId;
  if (!projectId) return 'This build has no EAS project id, so it cannot receive pushes (run `eas init`).';
  let token: string;
  try {
    token = (await Notifications.getExpoPushTokenAsync({ projectId })).data;
  } catch (e) {
    return `Could not get a push token: ${(e as Error).message}`;
  }
  await registerPushDevice(token, Platform.OS === 'ios' ? 'IOS' : 'ANDROID');
  await AsyncStorage.setItem(TOKEN_KEY, token);
  return null;
}

/** Unregisters the phone (turning pushes off, or logging out). Never throws. */
export async function disablePush(): Promise<void> {
  const token = await AsyncStorage.getItem(TOKEN_KEY);
  if (!token) return;
  await AsyncStorage.removeItem(TOKEN_KEY);
  await unregisterPushDevice(token).catch(() => undefined);
}

/** After logging in: registers the phone again (for this member, with a possibly new token). */
export async function refreshPushRegistration(): Promise<void> {
  if (!(await isPushEnabled())) return;
  const error = await enablePush().catch((e: Error) => e.message);
  if (error) console.log('[BW push]', error);
}

/** Calls `open` with the rox path of each push the member taps; returns the unsubscribe. */
export function onPushOpened(open: (url: string) => void): () => void {
  if (!pushSupported) return () => undefined;
  const handle = (response: Notifications.NotificationResponse | null) => {
    const url = response?.notification.request.content.data?.url;
    if (typeof url === 'string') open(url);
  };
  // a tap that started the app
  Notifications.getLastNotificationResponseAsync().then(handle).catch(() => undefined);
  const subscription = Notifications.addNotificationResponseReceivedListener(handle);
  return () => subscription.remove();
}
