import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * Minimal client for the BeWelcome GraphQL API (../graphql). Auth is a bearer token from
 * the `login` mutation, kept in AsyncStorage so the session survives restarts.
 */
const TOKEN_KEY = 'bw.graphql.token';

let endpoint = '';
let token: string | null = null;

export function setGraphqlEndpoint(url: string): void {
  endpoint = url;
}

export function getGraphqlEndpoint(): string {
  return endpoint;
}

export async function loadStoredToken(): Promise<string | null> {
  token = await AsyncStorage.getItem(TOKEN_KEY);
  return token;
}

export async function storeToken(value: string | null): Promise<void> {
  token = value;
  if (value) await AsyncStorage.setItem(TOKEN_KEY, value);
  else await AsyncStorage.removeItem(TOKEN_KEY);
}

export function hasToken(): boolean {
  return !!token;
}

/** An error the server returned (`code` is its extensions.code, e.g. FORBIDDEN). */
export class GraphqlError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

export async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  return send<T>({ 'Content-Type': 'application/json' }, JSON.stringify({ query, variables }));
}

/**
 * A file to upload: on the web the File itself, in the native apps what React Native's FormData
 * takes (the picked file's uri, a name and its type).
 */
export type UploadFile = Blob | { uri: string; name: string; type: string };

/**
 * A mutation with one file (the GraphQL multipart request spec, which the server understands):
 * the file is sent for the variable `fileVariable`.
 */
export async function gqlUpload<T>(query: string, fileVariable: string, file: UploadFile, variables: Record<string, unknown> = {}): Promise<T> {
  const form = new FormData();
  form.append('operations', JSON.stringify({ query, variables: { ...variables, [fileVariable]: null } }));
  form.append('map', JSON.stringify({ 0: [`variables.${fileVariable}`] }));
  // React Native's FormData takes { uri, name, type } objects; the DOM's takes Blobs
  form.append('0', file as Blob, file instanceof Blob ? 'picture' : file.name);
  // no Content-Type: fetch sets multipart/form-data with its boundary
  return send<T>({}, form);
}

async function send<T>(headers: Record<string, string>, body: string | FormData): Promise<T> {
  if (!endpoint) {
    throw new GraphqlError('No GraphQL server configured. Set EXPO_PUBLIC_GRAPHQL_URL.', 'NO_ENDPOINT');
  }
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        ...headers,
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body,
    });
  } catch {
    throw new GraphqlError(`Can't reach ${endpoint}. Is the GraphQL server running?`, 'NETWORK');
  }
  let result: { data?: T; errors?: { message: string; extensions?: { code?: string } }[] };
  try {
    result = await res.json();
  } catch {
    throw new GraphqlError(`Unexpected response from ${endpoint} (HTTP ${res.status}).`, 'BAD_RESPONSE');
  }
  if (result.errors?.length) {
    const first = result.errors[0];
    if (first.extensions?.code === 'UNAUTHENTICATED') await storeToken(null);
    throw new GraphqlError(first.message, first.extensions?.code);
  }
  return result.data as T;
}
