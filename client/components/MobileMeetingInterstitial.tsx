import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { Smartphone, Globe, Apple, PlayCircle, Loader2 } from "lucide-react";
import { api } from "@/lib/api-client";

/**
 * Mobile meeting-link interstitial — the CHOICE PAGE.
 *
 * Meeting links (https://app.metricorex.com/meetings/<code>) always open the
 * PHONE BROWSER first: this screen asks the user where to take the meeting.
 * Nothing fires automatically — "Open in the app" launches the app only on
 * tap (metricorex://, or Android intent:// with the store/page fallback);
 * "Continue with the web" renders the normal join flow. Desktop browsers
 * never see this — they go straight to the web flow.
 *
 * (This used to auto-fire the deep link on mount: Android then bounced
 * straight into the app or the Play Store before the page ever rendered —
 * exactly the behavior links must NOT have. The app launch is now strictly
 * user-initiated.)
 */

const isMobileDevice = () =>
  typeof navigator !== "undefined" &&
  (/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    // iPadOS 13+ masquerades as desktop Safari
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

const isAndroid = () => /Android/i.test(navigator.userAgent || "");
const isIOS = () => /iPhone|iPad|iPod/i.test(navigator.userAgent || "") || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

const ANDROID_PACKAGE = "com.metricorex.app";
const APP_SCHEME = "metricorex";

interface StoreLinks {
  app_store_url: string | null;
  play_store_url: string | null;
}

export function useStoreLinks() {
  const [links, setLinks] = useState<StoreLinks>({ app_store_url: null, play_store_url: null });
  useEffect(() => {
    let alive = true;
    api
      .get("/public/app-links")
      .then((res: any) => {
        if (!alive) return;
        const data = res?.data?.data || res?.data || {};
        setLinks({
          app_store_url: data.app_store_url || null,
          play_store_url: data.play_store_url || null,
        });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  return links;
}

export function DownloadAppButtons({ links, className }: { links: StoreLinks; className?: string }) {
  const hasLinks = !!(links.app_store_url || links.play_store_url);
  if (!hasLinks) {
    // No store link configured yet — show Coming soon placeholders so the
    // download option never just disappears.
    return (
      <div className={`flex flex-col gap-2 sm:flex-row ${className || ""}`}>
        <span className="flex flex-1 items-center justify-center gap-2 rounded-xl border bg-white/10 px-5 py-3 text-sm font-semibold text-white/70">
          <PlayCircle className="h-5 w-5" />
          Google Play — coming soon
        </span>
        <span className="flex flex-1 items-center justify-center gap-2 rounded-xl border bg-white/10 px-5 py-3 text-sm font-semibold text-white/70">
          <Apple className="h-5 w-5" />
          App Store — coming soon
        </span>
      </div>
    );
  }
  return (
    <div className={`flex flex-col gap-2 sm:flex-row ${className || ""}`}>
      {links.play_store_url && (
        <a
          href={links.play_store_url}
          target="_blank"
          rel="noreferrer"
          className="flex flex-1 items-center justify-center gap-2 rounded-xl border bg-black px-5 py-3 text-sm font-semibold text-white transition hover:bg-black/85"
        >
          <PlayCircle className="h-5 w-5" />
          Get it on Google Play
        </a>
      )}
      {links.app_store_url && (
        <a
          href={links.app_store_url}
          target="_blank"
          rel="noreferrer"
          className="flex flex-1 items-center justify-center gap-2 rounded-xl border bg-black px-5 py-3 text-sm font-semibold text-white transition hover:bg-black/85"
        >
          <Apple className="h-5 w-5" />
          Download on the App Store
        </a>
      )}
    </div>
  );
}

export default function MobileMeetingInterstitial({
  meetingCode,
  children,
}: {
  meetingCode: string;
  children: React.ReactNode;
}) {
  const location = useLocation();
  const [isMobile] = useState(isMobileDevice);
  const [continueOnWeb, setContinueOnWeb] = useState(false);
  const [showStores, setShowStores] = useState(false);
  const [launching, setLaunching] = useState(false);
  const links = useStoreLinks();

  // No auto-fire: the app launch happens ONLY when the user taps the button
  // below — the page itself is the "web or mobile" choice the link opens.
  const openInApp = () => {
    setLaunching(true);
    const deepLink = `${APP_SCHEME}://meetings/${encodeURIComponent(meetingCode)}`;
    if (isAndroid()) {
      // intent:// launches the app when installed and falls back to the
      // browser (this page) otherwise — the most reliable Android path.
      const intentUrl =
        `intent://meetings/${encodeURIComponent(meetingCode)}#Intent;` +
        `scheme=${APP_SCHEME};package=${ANDROID_PACKAGE};S.browser_fallback_url=${encodeURIComponent(location.pathname)};end`;
      window.location.href = intentUrl;
    } else {
      window.location.href = deepLink;
    }
    // App didn't take over in 2.5s → surface the download buttons.
    window.setTimeout(() => {
      setLaunching(false);
      setShowStores(true);
    }, 2500);
  };

  if (!isMobile || continueOnWeb) {
    return <>{children}</>;
  }

  return (
    <div className="flex min-h-[70vh] items-center justify-center px-4 py-10">
      <div className="w-full max-w-md space-y-6 text-center">
        <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-primary/10">
          <Smartphone className="h-8 w-8 text-primary" />
        </div>
        <div className="space-y-2">
          <h1 className="text-2xl font-bold tracking-tight">Join this meeting</h1>
          <p className="text-sm text-muted-foreground">
            Open this meeting in the Metroflow mobile app, or continue in the browser — your
            choice.
          </p>
        </div>

        <div className="space-y-3">
          <button
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground transition hover:bg-primary/90 disabled:opacity-70"
            disabled={launching}
            onClick={openInApp}
          >
            {launching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Smartphone className="h-4 w-4" />}
            Open in the app
          </button>
          <button
            className="flex w-full items-center justify-center gap-2 rounded-xl border px-5 py-3 text-sm font-semibold transition hover:bg-muted"
            onClick={() => setContinueOnWeb(true)}
          >
            <Globe className="h-4 w-4" />
            Continue with the web
          </button>
        </div>

        {showStores && (
          <div className="space-y-3 rounded-2xl border p-4">
            <p className="text-xs font-medium text-muted-foreground">
              Don't have the app yet? Download it here:
            </p>
            <DownloadAppButtons links={links} />
          </div>
        )}
      </div>
    </div>
  );
}
