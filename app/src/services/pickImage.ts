import { Platform } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import type { UploadFile } from '../api/graphqlClient';

/**
 * Lets the member pick a picture from the phone's library (on the web: a file), ready to upload;
 * null when they cancel. On the web this must run straight from a press.
 */
export async function pickImage(options: { square?: boolean } = {}): Promise<UploadFile | null> {
  const picked = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    allowsEditing: !!options.square,
    aspect: options.square ? [1, 1] : undefined,
    quality: 0.9,
  });
  const asset = picked.canceled ? null : picked.assets?.[0];
  if (!asset) return null;
  if (Platform.OS === 'web' && asset.file) return asset.file;
  return { uri: asset.uri, name: asset.fileName ?? 'picture.jpg', type: asset.mimeType ?? 'image/jpeg' };
}
