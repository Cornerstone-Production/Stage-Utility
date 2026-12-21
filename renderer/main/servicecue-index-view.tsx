import { useEffect, useMemo, useState } from "react";
import { Tooltip } from "../components/ui/tooltip";
import { ErrorNote } from "../components/ui/error-note";
import { Loader2Icon, ListChecksIcon, ArrowRightIcon, ChevronDownIcon } from "lucide-react";

import { pcoConnected, useStageState } from "./use-stage-state";
import { invoke } from "../lib/api";
import { LISTS_RETRY_MS, useLiveServiceCueLists } from "../lib/use-live-servicecue-lists";
import { refreshWhileMounted } from "../lib/live-refresh";
import { useFailedReads } from "../lib/use-failed-reads";
import { useResyncOn } from "../lib/use-resync-on";
import { cn } from "../lib/cn";
import { INLINE_LINK, QUIET_LINK } from "../lib/link-classes";
import { useOriginHref } from "../lib/back-target";
import { ALL_COLUMNS_SLUG, slugOf, slugify } from "@main/services/servicecue-slug";
import { SERVICES_NOT_SENT, isPublicMode, notPublishedYet } from "../lib/public-mode";
import { useImageLoad } from "../lib/use-image-load";
import { BrandLogo } from "../components/brand-logo";

const MESSAGE = "text-body text-fg-subtle text-center max-w-xs self-center";

// Implicit layout that shows every note-category column — always available so the
// landing page works before any custom layout is configured (Phase 3 adds those).
export const ALL_COLUMNS_LAYOUT_ID = "__all__";

/**
 * The brand image the chromeless landing page draws above its list: the Branding page's
 * empty slot image, always one colour as on a slot, else the app logo as it is set to
 * draw. Null when neither is set. (A server older than its Worker sends no
 * `emptySlotLogo`, and that falls through to the logo.)
 */
function landingImage(
  state: Pick<StageState, "emptySlotLogo" | "appLogo" | "appLogoMonochrome"> | null | undefined,
): { src: string; monochrome: boolean } | null {
  if (state?.emptySlotLogo) return { src: state.emptySlotLogo, monochrome: true };
  if (state?.appLogo) return { src: state.appLogo, monochrome: state.appLogoMonochrome };
  return null;
}

/** Build a pretty ServiceCue URL: the service type's name, then the layout's slug
 *  (its id when the layout is unknown). The slug is the layout's stored one, which a
 *  rename does not change. */
export function serviceCueUrl(typeName: string, layoutId: string, slug?: string): string {
  const laySlug = layoutId === ALL_COLUMNS_LAYOUT_ID ? ALL_COLUMNS_SLUG : slug ?? layoutId;
  return `/servicecue/${encodeURIComponent(slugify(typeName))}/${encodeURIComponent(laySlug)}`;
}

// ServiceCue landing at "/servicecue". Lists PCO service types, each with a layout
// dropdown + open arrow, deep-linking to /servicecue/{serviceTypeId}/{layoutId}.
// Drawn in the kiosk design language.
/**
 * `standalone` is the chromeless `/servicecue` the tablet opens: no rail and no
 * context bar, so the page draws its own heading, as `/history` does. The
 * operator's `/servicecue/manage` renders inside the shell, which titles it.
 */
export function ServiceCueIndex({ standalone = false }: { standalone?: boolean } = {}) {
  const stage = useStageState();
  const stateLoading = stage.isLoading;
  const [types, setTypes] = useState<ServiceTypeDTO[] | null>(null);
  const [shownIds, setShownIds] = useState<string[]>([]);
  const { failed, fail, clear } = useFailedReads<"load" | "layouts" | "roles">("servicecue");
  // On the public page: the church has not sent one of the three yet (see notPublishedYet).
  const [notSent, setNotSent] = useState(false);
  // Lets a rundown's back arrow lead back to this page.
  const withThisPage = useOriginHref();
  const [sel, setSel] = useState<Record<string, string>>({});
  // A launcher for Planning Center's service types, so nothing is read until it
  // is connected (see pcoConnected).
  const pcoConfigured = pcoConnected(stage.state, stage.error);
  // A read tried while the state was unknown may have failed only because
  // Planning Center is not connected; once the state says so, that is the page.
  useResyncOn([pcoConfigured], () => {
    if (pcoConfigured === false) clear("load");
  });

  useEffect(() => { document.title = "ServiceCue"; }, []);

  // The service types and the landing page's choice of them. A read that fails is
  // tried again while it is failing (a 502 at boot, Planning Center still waking),
  // never on a timer while it is fine: nothing announces a change to either in the
  // building. On the public page the Worker's doc notices re-read them.
  useEffect(() => {
    if (!pcoConfigured) return;
    let cancelled = false;
    let latest = 0;
    let failing = false;
    const load = () => {
      const mine = ++latest;
      Promise.all([
        invoke<ServiceTypeDTO[]>("stage:listServiceTypes"),
        invoke<ServiceCueConfig>("servicecue:getConfig"),
      ])
        .then(([t, c]) => {
          if (cancelled || mine !== latest) return;
          failing = false;
          setTypes(t);
          setShownIds(c.serviceTypeIds ?? []);
          setNotSent(false);
          clear("load");
        })
        .catch((err: unknown) => {
          if (cancelled || mine !== latest) return;
          const missing = notPublishedYet(err);
          failing = !missing;
          setNotSent(missing);
          if (missing) clear("load");
          else fail("load", "the ServiceCue service types and landing page", err);
        });
    };
    load();
    const stopDocs = refreshWhileMounted(load, ["service-types", "servicecue-config"], null);
    const retry = isPublicMode() ? null : setInterval(() => { if (failing) load(); }, LISTS_RETRY_MS);
    return () => {
      cancelled = true;
      stopDocs();
      if (retry) clearInterval(retry);
    };
  }, [pcoConfigured, fail, clear]);
  // Read again when a layout is saved, and retried while failing.
  const { layouts } = useLiveServiceCueLists(!!pcoConfigured, { fail, clear }, { layouts: "the ServiceCue layouts" });
  const loadFailed = failed.has("load") || failed.has("layouts");

  // Layouts are global — every service type offers the same set.
  const globalLayouts = useMemo(() => [...(layouts ?? [])].sort((a, b) => a.order - b.order), [layouts]);

  // The curated set is authoritative: show exactly the enabled service types, in
  // the configured order. Nothing enabled → empty (guide the operator to the ServiceCue page).
  const rows = useMemo(() => {
    if (!types) return [];
    return shownIds
      .map((id) => types.find((t) => t.id === id))
      .filter((t): t is ServiceTypeDTO => !!t);
  }, [types, shownIds]);

  const options = [
    ...globalLayouts.map((l) => ({ value: l.id, label: l.name })),
    { value: ALL_COLUMNS_LAYOUT_ID, label: "All columns" },
  ];
  // Edit layouts sits under a centred message, and stays at the left everywhere else, the loading
  // spinner and the error included, so it does not jump left when the rows arrive.
  const messageShown =
    pcoConfigured === false || notSent || (!loadFailed && !!types && !stateLoading && rows.length === 0);
  const selectedFor = (typeId: string) => sel[typeId] ?? globalLayouts[0]?.id ?? ALL_COLUMNS_LAYOUT_ID;
  // Only the chromeless page brands itself; the shell around /servicecue/manage already does.
  const image = standalone ? landingImage(stage.state) : null;
  const imageLoad = useImageLoad(image?.src ?? null);
  // With an image the visible heading goes: the image says whose page this is, and the rows
  // explain themselves. With none, or one that failed, the heading is what says what the
  // page is. Until the state, and then the image, have answered, neither is drawn, so a
  // branded page does not flash the heading on a cold load (the public page's state comes
  // over the internet).
  const headingShown = !stateLoading && (image === null || imageLoad.status === "failed");

  return (
    // Two URLs, one page. /servicecue is chromeless (isSharedChromelessPath),
    // like /history, and draws its own heading because nothing else on the
    // screen says what it is; /servicecue/manage sits in the shell, which
    // titles it, so the heading would be a second one there.
    <div className="flex flex-col h-full overscroll-none pt-[env(safe-area-inset-top)]">
      {standalone &&
        (headingShown ? (
          // Its left edge lines up with the list's, so heading and rows read as one column.
          <div className="mx-auto w-full max-w-md pt-6 max-sm:pt-4">
            <h1 className="text-title2 font-semibold text-fg">ServiceCue</h1>
            <p className="text-subheadline text-fg-muted">Pick a service and a layout to open its rundown.</p>
          </div>
        ) : (
          <h1 className="sr-only">ServiceCue</h1>
        ))}
      {/* Scroll container + inner min-h-full centering wrapper: centers when the
          list is short, scrolls without clipping the ends when it's long. */}
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
        {/* CENTRED, in both axes. This is a launcher — four rows and an arrow —
            and left-aligned at the top of a page the width of a monitor it read
            as something that had come loose in the corner, with the rest of the
            screen empty behind it. The page's own title stays where the shell
            puts it; this is the content, and the content is the picker.

            `m-auto` rather than `justify-center`, because a flex child centred
            by justify has its overflowing top cut off when the list grows past
            the window — auto margins collapse instead of clipping. */}
        <div className="flex min-h-full py-8 max-sm:py-4">
        <div className="m-auto flex flex-col gap-2 w-full max-w-md">
          {/* Centred with the list, so the two centre together. 120px tall, 72px on a phone;
              as wide as the artwork, never wider than the list. The mask a monochrome image
              draws through needs the box sized, hence the measured ratio. Drawn only once it
              has loaded, so a failed image leaves no broken icon and no empty box. */}
          {image && imageLoad.status === "loaded" && (
            <div data-landing-logo className="flex justify-center mb-4 max-sm:mb-2">
              <BrandLogo
                logo={image.src}
                monochrome={image.monochrome}
                className="h-[120px] max-sm:h-[72px] max-w-full text-fg"
                style={{ aspectRatio: imageLoad.w / imageLoad.h }}
              />
            </div>
          )}

          {pcoConfigured === false ? (
            <p className={MESSAGE}>
              {/* Not on the public page, which has no settings to go to. */}
              {isPublicMode() ? "Connect Planning Center" : <a href="/settings/integrations" className={INLINE_LINK}>Connect Planning Center</a>} to use ServiceCue.
            </p>
          ) : notSent ? (
            <p className={MESSAGE}>{SERVICES_NOT_SENT}</p>
          ) : loadFailed ? (
            <ErrorNote>Couldn't load ServiceCue's service types and layouts.</ErrorNote>
          ) : !types || stateLoading ? (
            <div className="flex justify-center py-8"><Loader2Icon className="size-7 text-fg-subtle animate-spin" /></div>
          ) : rows.length === 0 ? (
            <p className={MESSAGE}>
              No service types enabled.{" "}
              {isPublicMode() ? (
                "Choose them on the ServiceCue layouts page, under Landing page."
              ) : (
                <a href="/servicecue/presets#landing" className={INLINE_LINK}>Choose them on the ServiceCue layouts page, under Landing page.</a>
              )}
            </p>
          ) : (
            rows.map((type) => {
              const cur = selectedFor(type.id);
              return (
                <div key={type.id} className="flex items-center gap-3 rounded-xl border border-line bg-surface px-4 py-3">
                  <ListChecksIcon className="size-5 text-fg-subtle shrink-0" />
                  <span className="text-body font-medium text-fg flex-1 truncate">{type.name}</span>
                  <div className="relative shrink-0">
                    <select
                      value={cur}
                      onChange={(e) => setSel((s) => ({ ...s, [type.id]: e.target.value }))}
                      className="appearance-none cursor-pointer rounded-lg bg-fill py-1.5 pl-3 pr-8 text-caption1 font-medium text-fg-muted outline-none transition-colors hover:bg-fill-hover hover:text-fg focus:text-fg"
                    >
                      {options.map((o) => <option key={o.value} value={o.value} className="bg-surface font-medium">{o.label}</option>)}
                    </select>
                    <ChevronDownIcon className="pointer-events-none absolute right-2 top-1/2 size-3.5 -translate-y-1/2 text-fg-subtle" />
                  </div>
                  <Tooltip label={`Open ${type.name}`}>
                    <a
                      href={withThisPage(serviceCueUrl(type.name, cur, slugOf(globalLayouts, cur)))}
                      className="flex items-center justify-center rounded-lg border border-line bg-surface size-8 shrink-0 transition-colors hover:bg-fill-hover"
                      aria-label={`Open ${type.name}`}
                    >
                      <ArrowRightIcon className="size-4 text-fg-muted" />
                    </a>
                  </Tooltip>
                </div>
              );
            })
          )}
          {/* Editing stays in the building: the public page has no layouts page to go to. */}
          {!isPublicMode() && (
            <a
              href="/servicecue/presets"
              className={cn(QUIET_LINK, "mt-2 text-caption1", messageShown ? "self-center" : "self-start")}
            >
              Edit layouts
            </a>
          )}
        </div>
        </div>
      </div>
    </div>
  );
}
