"use client";

import { on, postEventFp, request, supports, type SafeAreaInsets } from "@tma.js/sdk-react";
import { useEffect, useEffectEvent, useState } from "react";

let lastTelegramVersion: string | null = null;

function telegramVersion() {
  const url = new URL(window.location.href);
  const version = new URLSearchParams(url.hash.slice(1)).get("tgWebAppVersion")
    ?? url.searchParams.get("tgWebAppVersion");
  if (version && /^\d+(\.\d+){1,2}$/.test(version)) lastTelegramVersion = version;
  return lastTelegramVersion;
}

type TelegramInvoice = {
  openInvoice?: (url: string, callback: (status: string) => void) => void;
  isVersionAtLeast?: (version: string) => boolean;
};

export function telegramInvoiceOpener(): ((link: string) => Promise<string>) | null {
  const webApp = (window as Window & { Telegram?: { WebApp?: TelegramInvoice } }).Telegram?.WebApp;
  const native = webApp?.openInvoice;
  if (typeof native === "function" && webApp?.isVersionAtLeast?.("6.1") !== false) {
    return (link) => new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error("Invoice form timed out")), 120_000);
      try {
        native.call(webApp, link, (status) => {
          window.clearTimeout(timer);
          resolve(status);
        });
      } catch (error) {
        window.clearTimeout(timer);
        reject(error);
      }
    });
  }
  const version = telegramVersion();
  if (!version || !supports("web_app_open_invoice", version)) return null;
  return async (link) => {
    // Use the existing bridge in clients without the WebApp global. It avoids caching launch data.
    const slug = new URL(link).pathname.replace(/^\/(?:\$|invoice\/)/, "");
    const event = await request("web_app_open_invoice", "invoice_closed", {
      params: { slug }, capture: (value) => value.slug === slug, timeout: 120_000,
    });
    return event.status;
  };
}

export function useTelegramChrome(canGoBack: boolean, onBack: () => void) {
  const [version, setVersion] = useState<string | null>(null);
  const dispatchBack = useEffectEvent(onBack);

  useEffect(() => {
    // Read only the presentation version. The auth provider owns signed launch data.
    const launchVersion = telegramVersion();
    if (!launchVersion) return;
    setVersion(launchVersion);
    postEventFp("web_app_ready");
    if (!supports("web_app_request_safe_area", launchVersion)) return;

    const root = document.documentElement;
    const setInsets = (name: string, insets: SafeAreaInsets) => {
      for (const edge of ["top", "right", "bottom", "left"] as const) {
        root.style.setProperty("--telegram-" + name + "-" + edge, Math.max(0, insets[edge]) + "px");
      }
    };
    const removeSafe = on("safe_area_changed", (insets) => setInsets("safe", insets));
    const removeContent = on("content_safe_area_changed", (insets) => setInsets("content", insets));
    postEventFp("web_app_request_safe_area");
    postEventFp("web_app_request_content_safe_area");
    return () => {
      removeSafe();
      removeContent();
      for (const name of ["safe", "content"]) {
        for (const edge of ["top", "right", "bottom", "left"]) {
          root.style.removeProperty("--telegram-" + name + "-" + edge);
        }
      }
    };
  }, []);

  useEffect(() => {
    if (!version || !supports("web_app_setup_back_button", version)) return;
    postEventFp("web_app_setup_back_button", { is_visible: canGoBack });
    if (canGoBack) return on("back_button_pressed", () => dispatchBack());
  }, [canGoBack, version]);
}
