/** Player clients, in the order they are tried. Bump versions here when YouTube retires one. */

export interface PlayerClient {
  /** Short name reported back in PlayerResult. */
  name: string;
  /** The `context.client` object sent in the request body. */
  context: Record<string, string | number>;
  userAgent: string;
  /** Value of the x-youtube-client-name header. */
  headerName: string;
}

export const IOS_CLIENT: PlayerClient = {
  name: "IOS",
  context: {
    clientName: "IOS",
    clientVersion: "21.26.4",
    deviceMake: "Apple",
    deviceModel: "iPhone16,2",
    osName: "iPhone",
    osVersion: "18.3.2.22D82",
    hl: "en",
    gl: "US",
  },
  userAgent: "com.google.ios.youtube/21.26.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
  headerName: "5",
};

export const ANDROID_CLIENT: PlayerClient = {
  name: "ANDROID",
  context: {
    clientName: "ANDROID",
    clientVersion: "21.26.364",
    androidSdkVersion: 30,
    osName: "Android",
    osVersion: "11",
    hl: "en",
    gl: "US",
  },
  userAgent: "com.google.android.youtube/21.26.364 (Linux; U; Android 11) gzip",
  headerName: "3",
};

export const PLAYER_CLIENTS: readonly PlayerClient[] = [IOS_CLIENT, ANDROID_CLIENT];

export const PLAYER_URL = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";

/** Per-request timeout. */
export const REQUEST_TIMEOUT_MS = 8000;
