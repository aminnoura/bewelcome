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

export interface SubscriptionHandlers<T> {
  onData: (data: T) => void;
  /** The stream is open: on the first connection and after every reconnect (time to resync). */
  onOpen?: () => void;
  /** The server ended the stream (e.g. roomEvents after leaving the room). Not retried. */
  onComplete?: () => void;
  /** The server refused the subscription (a GraphQL error, or the session ended). Not retried. */
  onError?: (error: GraphqlError) => void;
}

const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;

/**
 * A GraphQL subscription over server-sent events (the server's /graphql with
 * Accept: text/event-stream), on XMLHttpRequest, which streams on iOS, Android and the web
 * (React Native's fetch doesn't).
 *
 * - Each connection attempt reads the current token, so a new login is picked up.
 * - A dropped connection (network, server restart, 5xx) reconnects with backoff, 1 s up to 30 s,
 *   and calls onOpen again: refetch then, since events sent while away are lost.
 * - An ended session (HTTP 401 or UNAUTHENTICATED) stops for good and clears the token, as gql()
 *   does; so does any other GraphQL error, and the server's `complete`.
 *
 * Returns the function that ends the subscription.
 */
export function gqlSubscribe<T>(query: string, variables: Record<string, unknown>, handlers: SubscriptionHandlers<T>): () => void {
  let stopped = false;
  let xhr: XMLHttpRequest | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let delay = RETRY_MIN_MS;

  const stop = () => {
    stopped = true;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    const current = xhr;
    xhr = null;
    current?.abort();
  };
  const fail = (error: GraphqlError) => {
    if (stopped) return;
    stop();
    if (error.code === 'UNAUTHENTICATED') void storeToken(null);
    handlers.onError?.(error);
  };
  const retryLater = () => {
    if (stopped) return;
    retryTimer = setTimeout(connect, delay);
    delay = Math.min(RETRY_MAX_MS, delay * 2);
  };

  function connect() {
    retryTimer = null;
    if (stopped) return;
    if (!endpoint) {
      fail(new GraphqlError('No GraphQL server configured. Set EXPO_PUBLIC_GRAPHQL_URL.', 'NO_ENDPOINT'));
      return;
    }
    const request = new XMLHttpRequest();
    xhr = request;
    let processed = 0;
    let opened = false;

    const handleEvent = (block: string) => {
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith(':')) continue; // keep-alive ping
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (event === 'complete') {
        stop();
        handlers.onComplete?.();
        return;
      }
      if (event !== 'next' || !data.length) return;
      let result: { data?: T; errors?: { message: string; extensions?: { code?: string } }[] };
      try {
        result = JSON.parse(data.join('\n'));
      } catch {
        return;
      }
      if (result.errors?.length) {
        const first = result.errors[0];
        fail(new GraphqlError(first.message, first.extensions?.code));
        return;
      }
      if (result.data) handlers.onData(result.data);
    };

    const readEvents = () => {
      const text = request.responseText ?? '';
      let end: number;
      while (!stopped && xhr === request && (end = text.indexOf('\n\n', processed)) >= 0) {
        const block = text.slice(processed, end);
        processed = end + 2;
        handleEvent(block);
      }
    };

    request.onreadystatechange = () => {
      if (stopped || xhr !== request) return;
      const state = request.readyState; // 2 headers received, 3 loading, 4 done
      if (state < 2) return;
      if (request.status === 401) {
        fail(new GraphqlError('Your session ended. Log in again.', 'UNAUTHENTICATED'));
        return;
      }
      if (request.status >= 200 && request.status < 300 && !opened) {
        opened = true;
        delay = RETRY_MIN_MS;
        handlers.onOpen?.();
      }
      if (state >= 3) readEvents();
      if (state === 4 && !stopped && xhr === request) {
        // closed without `complete` (network, server restart, an error status): try again
        xhr = null;
        retryLater();
      }
    };
    request.open('POST', endpoint, true);
    request.setRequestHeader('Content-Type', 'application/json');
    request.setRequestHeader('Accept', 'text/event-stream');
    if (token) request.setRequestHeader('Authorization', `Bearer ${token}`);
    request.send(JSON.stringify({ query, variables }));
  }

  connect();
  return stop;
}
