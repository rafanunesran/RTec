import { isNativeApp } from "@/lib/pwa";

/** Caminho do RTec dentro de um link aberto no app (QR code de login: https://SITE/q/CODIGO ou rtec://q/CODIGO). */
export function appLinkPath(url: string): string | null {
  const m = url.match(/^rtec:\/\/q\/?([A-Za-z0-9-]{4,20})?/i) || url.match(/^https:\/\/[^/]+\/q\/([A-Za-z0-9-]{4,20})\/?(?:[?#].*)?$/i);
  return m ? `/q${m[1] ? `/${m[1]}` : ""}` : null;
}

/**
 * App Android: o QR code da TV lido pela camera abre o app (ja logado) na pagina /q, que so pede para confirmar.
 * Funciona com o app fechado (link de abertura) e com ele aberto (appUrlOpen).
 */
export function setupAppLinks() {
  if (!isNativeApp()) return;
  const go = (url?: string | null, launch = false) => {
    const path = url && appLinkPath(url);
    if (!path || location.pathname === path) return;
    // O link de abertura continua o mesmo enquanto o app vive: abre a pagina so uma vez (senao "Ir para o RTec" voltaria para ela).
    if (launch) {
      try {
        if (sessionStorage.getItem("rtec:launch-url") === url) return;
        sessionStorage.setItem("rtec:launch-url", url);
      } catch {
        /* sem armazenamento: segue */
      }
    }
    location.assign(path);
  };
  import("@capacitor/app")
    .then(async ({ App }) => {
      await App.addListener("appUrlOpen", (e) => go(e.url));
      go((await App.getLaunchUrl())?.url, true);
    })
    .catch(() => {});
}
