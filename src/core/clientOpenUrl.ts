/** GitHub Pages で公開する中継ページ。実体は docs/open-client/index.html */
const CLIENT_OPEN_PAGE_URL = "https://ciellllllllll.github.io/L4Discord_Bot/open-client/";

/** Steam クライアントでストアページを開く、ボタン用の https URL を作る */
export function buildSteamClientOpenUrl(appId: string): string {
  const url = new URL(CLIENT_OPEN_PAGE_URL);
  url.searchParams.set("steam", appId);
  return url.toString();
}

/** Epic Games Launcher でストアページを開く、ボタン用の https URL を作る */
export function buildEpicClientOpenUrl(storeUrl: string): string {
  const url = new URL(CLIENT_OPEN_PAGE_URL);
  url.searchParams.set("epic", new URL(storeUrl).pathname.slice(1));
  return url.toString();
}
