// resi-route.tsx: the Resi page. Every watched encoder and decoder, a tab for each kind:
// what is wrong, the pictures, and every reading side by side.
//
// Nothing plays until Start previews is pressed: each preview is 6 to 7 Mbps to this
// browser and may count as a viewer in Resi. Leaving the tab or the page, or hiding it,
// stops them all.

import { useCallback, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useParams, useRouter } from "@tanstack/react-router";
import { CircleAlertIcon, ExternalLinkIcon, PlayIcon, SlidersHorizontalIcon, SquareIcon } from "lucide-react";

import { plural } from "@main/services/plural";
import type { ResiDevice, ResiDeviceKind, ResiDevicesDTO, ResiHistoryDTO } from "@main/types/resi";
import { PageTabBar, type TabMark } from "../../components/page-tabs";
import { Button, EmptyState } from "../../components/ui";
import { invoke } from "../../lib/api";
import { formatAge } from "../../lib/age-label";
import { cn } from "../../lib/cn";
import { logToServer } from "../../lib/client-log";
import { useServerNow } from "../../lib/server-clock";
import { useIntegrations } from "../../main/use-integration-states";
import { useStatusChannel } from "../../main/use-status-channel";
import { useMeterContext } from "../../main/video/listen-meter";
import { AppLink } from "../app-link";
import { DeviceColumn, HISTORY_MINUTES } from "./device-column";
import { DeviceTile } from "./device-tile";
import { AlertLine, CARD, Num, Pill } from "./parts";
import type { Preview } from "./preview-video";
import { isRunning, problemAge, problemText } from "./resi-text";

const TABS = [
  { id: "encoders", name: "Encoders" },
  { id: "decoders", name: "Decoders" },
] as const;
type Tab = (typeof TABS)[number]["id"];
const KIND: Record<Tab, ResiDeviceKind> = { encoders: "encoder", decoders: "decoder" };

const MANAGE = "/settings/integrations?integration=resi";
const METERS = { meter: "the Resi page's meters", otherwise: "the pictures play without them", log: (_: string, message: string) => logToServer("resi", message) };

const readDevices = () => invoke<ResiDevicesDTO>("resi:getDevices");

/** Bare `/resi`, which is the Encoders tab, at that tab's own address. */
export function ResiRoute() {
  const router = useRouter();
  useEffect(() => void router.navigate({ to: "/resi/encoders", replace: true } as never), [router]);
  return null;
}

export function ResiTabRoute() {
  const router = useRouter();
  const { tab } = useParams({ strict: false }) as { tab?: string };
  const shown = TABS.find((t) => t.id === tab)?.id ?? "encoders";
  return <ResiPage tab={shown} onTab={(next) => void router.navigate({ to: `/resi/${next}` } as never)} />;
}

export function ResiPage({ tab, onTab }: { tab: Tab; onTab: (tab: Tab) => void }) {
  const { value, known } = useStatusChannel<ResiDevicesDTO>(readDevices, "resi:devices");
  const { states, known: integrationsKnown } = useIntegrations();
  const now = useServerNow(1000);
  const resi = states.find((s) => s.id === "resi");

  const devices = value?.devices ?? [];
  const connected = value?.connected ?? false;
  const wanted = resi?.enabled === true;
  const unreachable = wanted && known && !connected && (devices.length > 0 || resi.connection === "error");
  const alerts = devices.flatMap((device) => device.problems.map((problem) => ({ device, problem })));

  const markFor = (id: Tab): TabMark => {
    if (!connected) return {};
    const mine = devices.filter((d) => d.kind === KIND[id]);
    const bad = mine.filter((d) => d.problems.length > 0).length;
    if (bad) {
      return {
        said: plural(bad, "problem"),
        mark: (
          <span className="inline-flex items-center gap-[3px] text-caption1 text-danger-11">
            <CircleAlertIcon aria-hidden="true" className="size-3.5" />
            <Num>{String(bad)}</Num>
          </span>
        ),
      };
    }
    if (!mine.length) return {};
    const count = `${mine.filter(isRunning).length} ${id === "encoders" ? "live" : "playing"}`;
    return { said: count, mark: <span className="text-caption1 text-fg-muted"><Num>{count}</Num></span> };
  };

  return (
    <div className="@container mx-auto grid w-full max-w-[1480px] grid-cols-[minmax(0,1fr)] gap-3.5 pt-5 pb-10 max-sm:pt-4">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-[30px] leading-9 font-semibold tracking-[-.035em] text-fg">Resi</h1>
        <div className="flex flex-wrap items-center gap-2">
          {unreachable ? (
            <Pill tone="fault" role="status">Resi unreachable</Pill>
          ) : (
            connected && value?.updatedAt && (
              <Pill tone="live">
                <span>
                  Updated <Num>{formatAge((now - Date.parse(value.updatedAt)) / 1000, { seconds: true, ago: true })}</Num>
                </span>
              </Pill>
            )
          )}
          <Button asChild variant="filled">
            <a href="https://studio.resi.io" target="_blank" rel="noreferrer">
              <ExternalLinkIcon aria-hidden="true" className="size-[18px]" />
              Resi Studio
            </a>
          </Button>
          <Button asChild variant="filled">
            <AppLink to={MANAGE}>
              <SlidersHorizontalIcon aria-hidden="true" className="size-[18px]" />
              Manage devices
            </AppLink>
          </Button>
        </div>
      </div>
      <PageTabBar label="Resi" tabs={TABS} tab={tab} onSelect={onTab} onMove={onTab} idPrefix="resi-tab" panelId="resi-panel" markFor={markFor} />
      {(unreachable || alerts.length > 0) && (
        <div role="status" className="grid gap-[5px] rounded-[7px] border border-line bg-surface px-[13px] py-[9px]">
          {unreachable ? (
            <AlertLine tone="fault">Resi cannot be reached. The last readings are hidden until it answers.</AlertLine>
          ) : (
            alerts.map(({ device, problem }) => (
              <AlertLine key={`${device.kind}:${device.id}:${problem.kind}`} tone={problem.kind === "stopped-reporting" ? "warn" : "fault"}>
                <strong className="mr-1.5 font-semibold">{device.name}</strong>
                <Num>{problemText(problem)}</Num>
                {/* Not read out: this is a live region, and it would be again every minute. */}
                <span aria-hidden="true">
                  {" "}
                  <Num>{problemAge(problem, now) ?? ""}</Num>
                </span>
              </AlertLine>
            ))
          )}
        </div>
      )}
      <div id="resi-panel" role="tabpanel" tabIndex={0} aria-labelledby={`resi-tab-${tab}`} className="grid grid-cols-[minmax(0,1fr)] gap-3.5 focus-visible:outline-2 focus-visible:outline-offset-6 focus-visible:outline-focus">
        {integrationsKnown && !wanted ? (
          <EmptyState title="Resi is not set up" hint="Turn it on and sign in under Manage devices." />
        ) : value?.devices ? (
          // Keyed: its previews stop with the tab.
          <DevicePanel key={tab} tab={tab} devices={devices.filter((d) => d.kind === KIND[tab])} connected={connected} now={now} />
        ) : (
          !unreachable && <EmptyState title="Waiting for the first reading" />
        )}
      </div>
    </div>
  );
}

function DevicePanel({ tab, devices, connected, now }: { tab: Tab; devices: ResiDevice[]; connected: boolean; now: number }) {
  const [playing, setPlaying] = useState(false);
  const [large, setLarge] = useState<string | null>(null);
  const [previews, setPreviews] = useState<Record<string, Preview | null>>({});
  const { open, current } = useMeterContext(playing, METERS);
  const history = useQuery({
    queryKey: ["resi:history", HISTORY_MINUTES],
    queryFn: () => invoke<ResiHistoryDTO>("resi:history", { minutes: HISTORY_MINUTES }),
    refetchInterval: 60_000,
  });

  const stop = useCallback(() => {
    setPlaying(false);
    setPreviews({});
  }, []);
  useEffect(() => {
    const onHide = (): void => {
      if (document.visibilityState === "hidden") stop();
    };
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, [stop]);

  if (!devices.length) {
    return <EmptyState title={tab === "encoders" ? "No encoder is being watched" : "No decoder is being watched"} hint="Choose which to watch under Manage devices." />;
  }

  const shownLarge = devices.some((d) => d.id === large) ? large : null;
  const columns = { "--n": Math.min(devices.length, 4) } as React.CSSProperties;
  const heading = tab === "encoders" ? "What the encoders are sending" : "What the decoders are playing";
  return (
    <>
      <section aria-label="Previews" className={CARD}>
        <header className="mb-3.5 flex flex-wrap items-center justify-between gap-2.5">
          <h2 className="text-headline tracking-[-.02em]">{heading}</h2>
          <Button
            variant="filled"
            disabled={!connected && !playing}
            onClick={() => {
              if (playing) return stop();
              // In the press: a browser gives no sound to a page nobody has touched.
              open();
              setPlaying(true);
            }}
          >
            {playing ? <SquareIcon aria-hidden="true" className="size-4" /> : <PlayIcon aria-hidden="true" className="size-4" />}
            {playing ? "Stop previews" : "Start previews"}
          </Button>
        </header>
        <div style={columns} className={cn("grid gap-3.5 @max-[900px]:grid-cols-2 @max-[560px]:grid-cols-1", shownLarge ? "grid-cols-4" : "grid-cols-[repeat(var(--n),minmax(0,1fr))]")}>
          {devices.map((d) => (
            <DeviceTile
              key={d.id}
              device={d}
              connected={connected}
              playing={playing}
              preview={previews[d.id] ?? null}
              large={shownLarge === d.id}
              now={now}
              context={current}
              onPreview={(p) => setPreviews((all) => ({ ...all, [d.id]: p }))}
              onLarge={() => setLarge(shownLarge === d.id ? null : d.id)}
              className={shownLarge ? (shownLarge === d.id ? "col-start-1 col-end-4 row-start-1 row-span-6 @max-[900px]:col-span-full @max-[900px]:row-auto" : "col-start-4 @max-[900px]:col-auto") : undefined}
            />
          ))}
        </div>
        {tab === "decoders" && <p className="mt-3 text-footnote text-fg-muted">The stream each decoder is receiving. Resi does not send back the picture at the decoder's output.</p>}
      </section>
      <section aria-label="Stats" className={CARD}>
        <header className="mb-3.5">
          <h2 className="text-headline tracking-[-.02em]">Stats</h2>
        </header>
        <div style={columns} className="grid grid-cols-[repeat(var(--n),minmax(0,1fr))] gap-3.5 @max-[900px]:grid-cols-1 @max-[900px]:gap-[26px]">
          {devices.map((d) => (
            <DeviceColumn
              key={d.id}
              device={d}
              playing={playing && connected}
              preview={previews[d.id] ?? null}
              history={history.data ? { sampleSec: history.data.sampleSec, samples: history.data.devices.find((h) => h.id === d.id)?.samples ?? [] } : null}
              now={now}
              className="relative px-1.5 @max-[900px]:px-0 not-first:before:absolute not-first:before:bg-line not-first:before:content-[''] @min-[900px]:not-first:before:inset-y-0 @min-[900px]:not-first:before:-left-[7.5px] @min-[900px]:not-first:before:w-px @max-[900px]:not-first:before:inset-x-0 @max-[900px]:not-first:before:-top-[13px] @max-[900px]:not-first:before:h-px"
            />
          ))}
        </div>
      </section>
    </>
  );
}
