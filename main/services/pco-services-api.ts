// pco-services-api.ts — the Planning Center Services reads: service types, plans, notes,
// the rundown, people and teams, flattened to slim DTOs. Tiered in-memory cache
// (pco-read-cache.ts); every request goes through pco-http.ts.

import type { PcoAttachmentDTO, PcoItemTypeColor, PersonCardDTO, PlanDTO, PlanItemDTO, ServiceTypeDTO, TeamMemberDTO, TeamPositionDTO } from "../types/stage.js";
import { setAvatarGeometry } from "./avatar-geometry.js";
import { errorMessage } from "./errors.js";
import type { PlanNoteDTO } from "./plan-note-checklist.js";
import { PEOPLE_API_VERSION, PEOPLE_BASE, PcoNotFoundError, pcoHttp, readPcoPages, type PcoAccount, type PcoNode, type PcoPage, type PcoResponse } from "./pco-http.js";
import { isPcoId } from "./field-rules.js";
import { pcoAttachmentId, pcoId, pcoSegment, pcoUrl, type PcoUrl } from "./pco-path.js";
import { parsePrepTagName, type TaggedPeople } from "./pco-prep-tags.js";
import { PCO_FAILURE_HOLD_MS, PcoReadCache } from "./pco-read-cache.js";
import { scrub } from "./scrub.js";
import { serviceWindow } from "./service-window.js";

// Tiered cache TTLs. Slow-changing metadata used to share a single 30s TTL with
// everything, which re-pulled it constantly (the live timer polls every 1–4s and
// the auto-advance check reads plan times every tick). Split by volatility:
//   LONG   — effectively static within a service day (service types, note
//            categories, team positions, plan service times).
//   MEDIUM — plan content that can still be edited up to service time (plan list,
//            plan items, team members, attachments). Context-dependent: shorter
//            inside a service window, see mediumTtlMs.
//   getLive() stays UNCACHED — it's the live timer and must be real-time.
const TTL_LONG_MS = 15 * 60_000;
const TTL_MEDIUM_MS = 3 * 60_000;
/**
 * The MEDIUM tier while a service window is open.
 *
 * Three minutes is right for the 95% of the week that is not a service: plan
 * content barely moves and every re-pull is a request against a rate-limited
 * cloud API. It is wrong for the hours either side of a service, which is
 * precisely when someone is editing the plan and a stage display is showing the
 * result. 45s is short enough that an edit lands before the next thing happens on
 * stage and long enough that the live timer's ~1 Hz reads still coalesce onto one
 * request.
 */
const TTL_MEDIUM_WINDOW_MS = 45_000;

/**
 * The MEDIUM TTL for right now — read when an entry is READ, not when it is
 * written (see Ttl in pco-read-cache.ts).
 *
 * Evaluating at write time would stamp an absolute expiry onto the entry and
 * freeze the decision: an entry written three minutes before a window opens would
 * live out its full three minutes inside the window, and the tightening would not
 * take effect until the entry it was meant to shorten had already expired on its
 * own. Read-time evaluation means an entry that is READ inside a window is judged
 * by the window's TTL however long ago it was written. (An entry written inside a
 * window and not read until after it closed gets the full three minutes — correct,
 * and asserted in pco-window-ttl.test.ts.)
 *
 * "In a window" is `serviceWindow`'s definition — PCO plan times plus the
 * operator's configured lead and tail — and not a second one. It compares instants
 * against plan times, so there is no calendar-date or hour-of-day question here
 * and nothing that could disagree with the app time zone.
 *
 * Note this ignores `reconnectSchedule.enabled`, which switches the integration
 * reconnect back-off, not the freshness of PCO data. See the roster tick, which
 * reads the window the same way.
 */
function mediumTtlMs(): number {
  return serviceWindow.isActive() ? TTL_MEDIUM_WINDOW_MS : TTL_MEDIUM_MS;
}

/** A LONG read whose failure is held: one that throws its failure rather than parsing it
 *  to an empty answer. Held under its key, so a held failure is never read back as data. */
export const HELD = { ttl: TTL_LONG_MS, holdFailureMs: PCO_FAILURE_HOLD_MS };
/** Short-lived cache for attachment `open` signed URLs. PCO documents ~1h links,
 *  but measured against a live plan on 2026-09-03 one worked at +1, +2 and +3
 *  minutes and was rejected with HTTP 403 at +4 — a real lifetime between 3 and 4
 *  minutes. This TTL is only a first line; the real guard is pco-attachment-cache
 *  re-opening on a 401/403. */
const ATTACH_OPEN_TTL_MS = 2 * 60_000;
/** Pagination ceiling for /services/v2 collections. 100 × 6 is far past the
 *  longest plan or attachment list this has to draw, and a bound is what stops a
 *  malformed next-link becoming an infinite loop. Reaching it warns; see
 *  readPcoPages. */
const MAX_PAGES = 6;

/** One place, so the roster reader and the targeted invalidator cannot drift. */
function teamMembersCacheKey(appId: string, serviceTypeId: string, planId: string): string {
  return `team:${appId}:${serviceTypeId}:${planId}`;
}

/** True for PCO's auto-generated "initials" placeholder avatar (served at
 *  …/uploads/initials/AB.png when a person has no uploaded photo). Real photos
 *  live under …/uploads/person/…, so this reliably flags "no real photo". */
function isInitialsAvatar(url: string): boolean {
  return /\/uploads\/initials\//i.test(url);
}

/**
 * A person's photo from PCO attributes, tried in order: the first attribute set
 * with any photo field wins. PCO's auto-generated initials placeholder counts as
 * no photo, so the kiosk shows its own default avatar; a real photo is upgraded
 * from the 224px default to a near-native crop.
 */
function personPhoto(...attrSets: Array<Record<string, unknown> | undefined>): string | null {
  let url: string | null = null;
  for (const a of attrSets) {
    if (!a) continue;
    url =
      (a.photo_thumbnail_url != null && String(a.photo_thumbnail_url)) ||
      (a.photo_url != null && String(a.photo_url)) ||
      (a.avatar != null && String(a.avatar)) ||
      (a.photo_thumbnail != null && String(a.photo_thumbnail)) ||
      null;
    if (url) break;
  }
  if (!url || isInitialsAvatar(url)) return null;
  return highResAvatar(url);
}

/** Near-native size to request from PCO. Source originals are ~1000px square, so
 *  this is the practical ceiling — bigger just upscales. PCO returns a 224×224
 *  thumbnail by default, far too small for the large kiosk cards. */
const AVATAR_PX = 1000;

/** Upgrade a PCO avatar URL to high resolution. PCO's `?g=WxH#` param controls
 *  geometry (# = centered crop); rewrite an existing geometry or append one. */
function highResAvatar(url: string): string {
  return setAvatarGeometry(url, `${AVATAR_PX}x${AVATAR_PX}%23`);
}

/** One PCO plan row → PlanDTO. Shared by the future and past listings. */
function toPlanDTO(item: PcoNode): PlanDTO {
  return {
    id: item.id,
    title: String(item.attributes.title ?? item.attributes.series_title ?? item.attributes.dates ?? "Untitled"),
    seriesTitle:
      item.attributes.series_title != null && String(item.attributes.series_title) !== ""
        ? String(item.attributes.series_title)
        : null,
    sortDate: item.attributes.sort_date != null ? String(item.attributes.sort_date) : null,
    dates: item.attributes.dates != null ? String(item.attributes.dates) : null,
  };
}


/** Normalise PCO's item-type arrays. Anything without a usable name + #rrggbb is
 *  dropped rather than guessed at. */
function toItemColors(raw: unknown, custom: boolean): PcoItemTypeColor[] {
  if (!Array.isArray(raw)) return [];
  const out: PcoItemTypeColor[] = [];
  for (const e of raw) {
    const name = typeof e?.name === "string" ? e.name.trim() : "";
    const color = typeof e?.color === "string" ? e.color.trim().toLowerCase() : "";
    if (!name || !/^#[0-9a-f]{6}$/.test(color)) continue;
    out.push({ name, color, custom });
  }
  return out;
}

class PcoServicesApi {
  readonly reads = new PcoReadCache();

  /** Invalidate every cache entry scoped to one plan (its items, team, service
   *  times, attachments). Used for targeted refresh instead of nuking the lot. */
  clearPlanCache(planId: string): void {
    this.reads.clear((key) => key.includes(`:${planId}`) || key.endsWith(planId));
  }

  /**
   * Drop just one plan's ROSTER, so the next read is a real request.
   *
   * Narrower than clearPlanCache on purpose. The in-window roster tick runs every
   * minute for hours, and clearing the plan's items, notes, attachments and times
   * alongside it would turn one request a minute into a handful.
   *
   * Must build the same key `listTeamMembers` writes.
   */
  clearTeamMembersCache(serviceTypeId: string, planId: string): void {
    if (pcoHttp.configured) this.reads.delete(teamMembersCacheKey(pcoHttp.account().appId, serviceTypeId, planId));
  }

  clearCache(): void {
    this.reads.clear();
  }

  /** How many service types these credentials can see: credentials that may not be the
   *  ones in use, checked through this client's gate and rate limit without changing the
   *  account the app reads with. Never through the read cache, which is keyed by App ID
   *  alone: a candidate secret for the App ID in use would be answered by the account's
   *  cached service types, and its failure held where the account's next read finds it. */
  async checkCredentials(appId: string, secret: string): Promise<number> {
    return (await this.fetchServiceTypes({ appId, secret })).length;
  }

  /** Human label for where a file is attached (so the picker can disambiguate). */
  private attachableLabel(item: PcoNode): string | null {
    const rel = item.relationships?.attachable?.data;
    const t = rel && !Array.isArray(rel) ? rel.type : null;
    switch (t) {
      case "Plan": return "Plan file";
      case "ServiceType": return "Service type";
      case "Arrangement": return "Song chart";
      case "Song": return "Song";
      case "Item": return "Item";
      case "Media": return "Media";
      default: return t ?? null;
    }
  }

  private mapAttachment(item: PcoNode): PcoAttachmentDTO {
    const a = item.attributes;
    const pageOrderRaw = a.page_order;
    return {
      id: item.id,
      filename: String(a.filename ?? a.name ?? "file"),
      contentType: a.content_type != null && String(a.content_type) !== "" ? String(a.content_type) : null,
      fileSizeBytes: typeof a.file_size === "number" ? a.file_size : null,
      updatedAt: typeof a.updated_at === "string" && a.updated_at !== "" ? a.updated_at : null,
      thumbnailUrl: a.thumbnail_url != null && String(a.thumbnail_url) !== "" ? String(a.thumbnail_url) : null,
      pageOrder:
        typeof pageOrderRaw === "number"
          ? pageOrderRaw
          : pageOrderRaw != null && Number.isFinite(Number(pageOrderRaw))
            ? Number(pageOrderRaw)
            : null,
      sourceLabel: this.attachableLabel(item),
    };
  }

  /**
   * Every file associated with a plan via the `all_attachments` endpoint — plan
   * Files (e.g. the stage plot), service-type files, and item/song/arrangement
   * charts in a single paginated call. (The plain `/attachments` endpoint only
   * returns directly-attached plan files and can report 0 even when the plan has
   * a stage plot, so `all_attachments` is the correct source.) Cached MEDIUM.
   */
  async listPlanAttachments(serviceTypeId: string, planId: string, acct = pcoHttp.account()): Promise<PcoAttachmentDTO[]> {
    return this.reads.read(`attachments:${acct.appId}:${planId}`, async () => {
      const out: PcoAttachmentDTO[] = [];
      const seen = new Set<string>();

      // Follow pagination (bounded) so big plans don't truncate, without runaway
      // loops. The offset rules live in readPcoPages, once, for all three readers.
      await readPcoPages(
        pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/plans/${pcoId("planId", planId)}/all_attachments?per_page=100`,
        MAX_PAGES,
        "pco",
        (url) => pcoHttp.request(url, acct),
        (json) => {
          for (const n of Array.isArray(json.data) ? json.data : [json.data]) {
            if (!seen.has(n.id)) {
              seen.add(n.id);
              out.push(this.mapAttachment(n));
            }
          }
        },
      );

      return out;
    }, { ttl: mediumTtlMs });
  }

  /**
   * Request a temporary download link for a plan attachment. PCO hands out
   * short-lived S3 URLs via the `open` action, so callers should download promptly
   * (we cache the bytes by attachment id and version, see pco-attachment-cache).
   * Pass `{ fresh: true }` to bypass the signed-URL cache after a link is rejected.
   * `version` is the file's version (see attachmentVersion): the signed link is
   * cached per id AND version, so a file replaced under the same id is not
   * answered with the old file's link.
   */
  async openAttachment(
    serviceTypeId: string,
    planId: string,
    attachmentId: string,
    opts?: { fresh?: boolean; version?: string },
    acct = pcoHttp.account(),
  ): Promise<{ url: string; contentType: string | null }> {
    // Cache the signed URL briefly so N kiosks showing the same plan file don't
    // each POST an `open`. A caller that just saw the link rejected asks for a
    // fresh one, which must not be answered from that cache.
    const cacheKey = `attach-open:${acct.appId}:${attachmentId}:${opts?.version ?? ""}`;
    if (!opts?.fresh) {
      const cached = this.reads.get<{ url: string; contentType: string | null }>(cacheKey);
      if (cached) return cached;
    }

    // `all_attachments/{id}/open` is the uniform open action for every attachable
    // type (plan file, service-type file, item/arrangement chart).
    const url = pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/plans/${pcoId("planId", planId)}/all_attachments/${pcoAttachmentId("attachmentId", attachmentId)}/open`;
    const json = await pcoHttp.postJson(url, acct);
    const node = (Array.isArray(json.data) ? json.data[0] : json.data) as PcoNode | undefined;
    const a = node?.attributes ?? {};
    const dl = a.attachment_url ?? a.url;
    if (typeof dl !== "string" || !dl) {
      throw new Error("PCO did not return a download URL for this attachment");
    }
    const ct = a.content_type;
    const result = { url: dl, contentType: typeof ct === "string" && ct ? ct : null };
    this.reads.set(cacheKey, result, ATTACH_OPEN_TTL_MS);
    return result;
  }

  async listServiceTypes(acct = pcoHttp.account()): Promise<ServiceTypeDTO[]> {
    // A failure held like the other long reads (HELD): every rundown, the plan scan
    // and the reconnect windows read this, and a 429 episode must not be asked again by each.
    return this.reads.read(`service-types:${acct.appId}`, () => this.fetchServiceTypes(acct), HELD);
  }

  /** The service types `acct` can see, asked of Planning Center every time. */
  private async fetchServiceTypes(acct: PcoAccount): Promise<ServiceTypeDTO[]> {
    const json = await pcoHttp.request(pcoUrl`/service_types?per_page=100`, acct);
    const items = Array.isArray(json.data) ? json.data : [json.data];
    return items.map((item) => ({
      id: item.id,
      name: String(item.attributes.name ?? "Unknown"),
      // Free: this resource already carries the colors, we just stopped throwing
      // them away. `index` is PCO's palette slot and is not useful to us.
      itemTypeColors: [
        ...toItemColors(item.attributes.standard_item_types, false),
        ...toItemColors(item.attributes.custom_item_types, true),
      ],
    }));
  }

  async listUpcomingPlans(serviceTypeId: string, acct = pcoHttp.account()): Promise<PlanDTO[]> {
    return this.reads.read(`plans:${acct.appId}:${serviceTypeId}`, async () => {
      const url = pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/plans?filter=future&order=sort_date&per_page=25`;
      const json = await pcoHttp.request(url, acct);
      const items = Array.isArray(json.data) ? json.data : [json.data];

      const result: PlanDTO[] = items.map(toPlanDTO);

      return result;
    }, { ttl: mediumTtlMs });
  }

  /**
   * Recently-past plans, newest first — for the manual picker only.
   *
   * Auto plan selection and the reconnect windows deliberately keep using
   * `listUpcomingPlans`: a past plan must never be auto-selected, and a window
   * derived from one would already have closed.
   */
  async listRecentPlans(serviceTypeId: string, acct = pcoHttp.account(), days = 30): Promise<PlanDTO[]> {
    return this.reads.read(`plans:past:${acct.appId}:${serviceTypeId}:${days}`, async () => {
      // PCO orders `past` oldest-first, so ask in reverse to get the most recent
      // page rather than the oldest plans this service type ever had.
      const url = pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/plans?filter=past&order=-sort_date&per_page=25`;
      const json = await pcoHttp.request(url, acct);
      const items = Array.isArray(json.data) ? json.data : [json.data];

      const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
      const result = items
        .map(toPlanDTO)
        .filter((p) => {
          const t = p.sortDate ? Date.parse(p.sortDate) : NaN;
          return Number.isFinite(t) && t >= cutoff;
        });

      return result;
    }, { ttl: mediumTtlMs });
  }

  /** Ordered note-category names for a service type (the script columns). Cached. */
  async listItemNoteCategories(serviceTypeId: string, acct = pcoHttp.account()): Promise<string[]> {
    return this.noteCategoryNames(serviceTypeId, "item_note_categories", acct);
  }

  /**
   * Ordered names from a `*_note_categories` collection on a service type.
   *
   * Shared by the item-note columns and the plan-note categories, which are two
   * different endpoints returning the same shape. Written once because this
   * repository's most expensive recurring mistake is fixing one copy of a thing
   * that exists in several — the pagination, the sequence sort and the
   * held-failure rule would all have had to be got right twice.
   */
  private async noteCategoryNames(
    serviceTypeId: string,
    collection: "item_note_categories" | "plan_note_categories",
    acct: PcoAccount,
  ): Promise<string[]> {
    const url = pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/${pcoSegment("collection", collection)}?per_page=100`;
    // A failed read throws to the caller, which names it ([pco] on the route) and answers 502,
    // never an empty list: Planning Center being down must not read as "this service type has
    // no note categories". The failure is held, never as an empty list: see HELD.
    return this.reads.read(`${collection}:${acct.appId}:${serviceTypeId}`, async () => {
      const json = await pcoHttp.request(url, acct);
      const items = Array.isArray(json.data) ? json.data : [];
      return items
        .map((n) => ({
          name: typeof n.attributes.name === "string" ? n.attributes.name : "",
          sequence: typeof n.attributes.sequence === "number" ? n.attributes.sequence : 0,
        }))
        .filter((c) => c.name)
        .sort((a, b) => a.sequence - b.sequence)
        .map((c) => c.name);
    }, HELD);
  }

  /** The plan-note categories a service type offers, for the checklist picker. */
  async listPlanNoteCategories(serviceTypeId: string, acct = pcoHttp.account()): Promise<string[]> {
    return this.noteCategoryNames(serviceTypeId, "plan_note_categories", acct);
  }

  /**
   * Every team name on a service type, for the checklist picker.
   *
   * Its own request rather than deriving from listTeamPositions, which already
   * has the teams cached: a team with no positions defined does not appear
   * there, and a picker that silently omits an option somebody uses is worse
   * than one extra request every fifteen minutes.
   */
  async listTeamNames(serviceTypeId: string, acct = pcoHttp.account()): Promise<string[]> {
    const url = pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/teams?per_page=100`;
    // A failed read throws (held, see HELD), so the checklist picker says Planning
    // Center could not be read rather than offering no teams.
    return this.reads.read(`team-names:${acct.appId}:${serviceTypeId}`, async () => {
      const json = await pcoHttp.request(url, acct);
      const items = Array.isArray(json.data) ? json.data : [];
      return [
        ...new Set(
          items
            .map((n) => (typeof n.attributes.name === "string" ? n.attributes.name : ""))
            .filter(Boolean),
        ),
      ].sort((a, b) => a.localeCompare(b));
    }, HELD);
  }

  /**
   * A plan's NOTES — the ones written at the top of the plan for a team, not the
   * per-item notes that fill the rundown columns above.
   *
   * These are what a production lead already writes each week ("Assigned Teams"
   * in PCO), so pulling them is what lets one checklist live in one place
   * instead of being copied into this app and going stale.
   *
   * `category_name` rides on the note's own attributes, so grouping by category
   * costs no second request. Team names do need `include=teams`.
   */
  async listPlanNotes(serviceTypeId: string, planId: string, acct = pcoHttp.account()): Promise<PlanNoteDTO[]> {
    return this.reads.read(`plan-notes:${acct.appId}:${planId}`, async () => {
      const url = pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/plans/${pcoId("planId", planId)}/notes?include=teams&per_page=100`;
      const json = await pcoHttp.request(url, acct);
      const nodes = Array.isArray(json.data) ? json.data : [json.data];

      const teamById = new Map<string, string>();
      for (const n of json.included ?? []) {
        if (n.type === "Team" && typeof n.attributes.name === "string" && n.attributes.name) {
          teamById.set(n.id, n.attributes.name);
        }
      }

      const out: PlanNoteDTO[] = [];
      for (const node of nodes) {
        if (!node) continue;
        const content = typeof node.attributes.content === "string" ? node.attributes.content : "";
        if (!content.trim()) continue; // an empty note is not a note
        // PCO documents `teams` as to_one, but the plan editor lets a note be
        // assigned to SEVERAL teams and then sends an array. Reading only one
        // shape would drop every team on a multi-team note — silently, and only
        // for the churches that use the feature the most.
        const rel = node.relationships?.teams?.data;
        const refs = Array.isArray(rel) ? rel : rel ? [rel] : [];
        out.push({
          id: node.id,
          categoryName: typeof node.attributes.category_name === "string" ? node.attributes.category_name : "",
          content,
          teamNames: refs.map((r) => teamById.get(r.id)).filter((n): n is string => !!n),
        });
      }

      // One page only, on purpose: a plan carries a handful of notes, not
      // hundreds. Said out loud rather than truncated in silence, so a church that
      // somehow passes 100 leaves a trace instead of losing rows off the bottom.
      if (nodes.length >= 100) {
        console.warn(`[pco] plan ${scrub(planId)} returned a full page of notes; any beyond 100 are not shown`);
      }

      return out;
    }, { ttl: mediumTtlMs });
  }

  /**
   * The full ordered rundown of a plan's items, with each item's notes grouped by
   * note-category name (the Audio/Band/MD/Vocals columns). `item_type === "header"`
   * marks a section row. Paginated + cached MEDIUM.
   */
  async listPlanItems(serviceTypeId: string, planId: string, acct = pcoHttp.account()): Promise<PlanItemDTO[]> {
    return this.reads.read(`plan-items:${acct.appId}:${planId}`, async () => {
      const out: PlanItemDTO[] = [];

      await readPcoPages(
        pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/plans/${pcoId("planId", planId)}/items?include=item_notes,arrangement&per_page=100`,
        MAX_PAGES,
        "pco",
        (url) => pcoHttp.request(url, acct, undefined, pcoHttp.timeoutMs.planItems),
        (json) => {
          const items = Array.isArray(json.data) ? json.data : [json.data];

          // Index included ItemNote nodes by id (carry content + category_name).
          const notesById = new Map<string, { category: string; content: string }>();
          // Index included Arrangement nodes by id (carry bpm, meter + arrangement name).
          const arrById = new Map<string, { bpm: number | null; meter: string | null; name: string | null }>();
          for (const n of json.included ?? []) {
            if (n.type === "ItemNote") {
              const category = typeof n.attributes.category_name === "string" ? n.attributes.category_name : "";
              const content = typeof n.attributes.content === "string" ? n.attributes.content : "";
              if (category && content) notesById.set(n.id, { category, content });
            } else if (n.type === "Arrangement") {
              arrById.set(n.id, {
                bpm: typeof n.attributes.bpm === "number" ? n.attributes.bpm : null,
                meter: typeof n.attributes.meter === "string" && n.attributes.meter ? n.attributes.meter : null,
                name: typeof n.attributes.name === "string" && n.attributes.name ? n.attributes.name : null,
              });
            }
          }

          for (const item of items) {
            const a = item.attributes;
            const noteRefs = item.relationships?.item_notes?.data;
            const notesByCategory: Record<string, string> = {};
            if (Array.isArray(noteRefs)) {
              for (const ref of noteRefs) {
                const note = notesById.get(ref.id);
                if (note) notesByCategory[note.category] = note.content;
              }
            }
            const arrRef = item.relationships?.arrangement?.data;
            const arr = arrRef && !Array.isArray(arrRef) ? arrById.get(arrRef.id) : undefined;
            out.push({
              id: item.id,
              title: String(a.title ?? a.description ?? "Untitled"),
              itemType: typeof a.item_type === "string" ? a.item_type : "item",
              lengthSec: typeof a.length === "number" ? a.length : 0,
              sequence: typeof a.sequence === "number" ? a.sequence : out.length,
              notesByCategory,
              description: typeof a.description === "string" && a.description ? a.description : null,
              songKey: typeof a.key_name === "string" && a.key_name ? a.key_name : null,
              bpm: arr?.bpm ?? null,
              meter: arr?.meter ?? null,
              arrangementName: arr?.name ?? null,
              servicePosition: typeof a.service_position === "string" ? a.service_position : null,
            });
          }
        },
      );

      out.sort((a, b) => a.sequence - b.sequence);
      return out;
    }, { ttl: mediumTtlMs });
  }


  /** The organization's IANA time zone (e.g. "America/Chicago"), used to render
   *  projected clock times in the plan's local time rather than the viewer's. */
  async listOrgTimeZone(acct = pcoHttp.account()): Promise<string | null> {
    // A failed read throws (held, see HELD); null means the organization has no zone
    // set, and that answer is held too, so a rundown does not ask again.
    return this.reads.read(`org-tz:${acct.appId}`, async () => {
      const json = await pcoHttp.request(pcoUrl``, acct);
      const data = !Array.isArray(json.data) ? json.data : null;
      return data && typeof data.attributes.time_zone === "string" ? data.attributes.time_zone : null;
    }, HELD);
  }

  /**
   * One person by Planning Center ID, for a by-person slot whose person is not
   * scheduled on the plan. Null when PCO has no such person (a 404); any other
   * failure throws. Cached long: a name and photo rarely change.
   */
  async getPerson(personId: string, acct = pcoHttp.account()): Promise<PersonCardDTO | null> {
    // Typed into the slot editor, so it can be anything. A value that is not a PCO id
    // is nobody, which is what the 404 it used to cost a request said.
    if (!isPcoId(personId)) return null;
    const cacheKey = `person:${acct.appId}:${personId}`;
    const cached = this.reads.get<PersonCardDTO>(cacheKey);
    if (cached) return cached;
    // Services only knows people added to Services ("A person added to Planning
    // Center Services"), so someone who is in the church's People database but has
    // never been on a Services team is a 404 here. The slot's person ID is the
    // account-wide one, so ask People next before calling them nobody.
    let node = await this.readPersonNode(() =>
      pcoHttp.request(pcoUrl`/people/${pcoId("personId", personId)}`, acct),
    );
    if (!node) {
      try {
        node = await this.readPersonNode(() =>
          pcoHttp.get(`${PEOPLE_BASE}/people/${pcoId("personId", personId).value}`, acct, PEOPLE_API_VERSION),
        );
      } catch (err) {
        // Say which of the two reads failed: a People 403 (the credentials have no
        // People access) must not read as a Services failure on /log. The error
        // keeps its own class, so a PcoAuthError is still one to its caller.
        if (err instanceof Error) {
          err.message = `People API: ${err.message}`;
          throw err;
        }
        throw new Error(`People API: ${errorMessage(err)}`, { cause: err });
      }
    }
    if (!node) return null;
    const a = node.attributes;
    const joined = [a.first_name, a.last_name].filter((v) => v != null && String(v) !== "").join(" ");
    const card: PersonCardDTO = {
      name: (a.full_name != null && String(a.full_name)) || (a.name != null && String(a.name)) || joined || "Unknown",
      photoUrl: personPhoto(a),
    };
    this.reads.set(cacheKey, card, TTL_LONG_MS);
    return card;
  }

  /** One person record from either product, or null when that product has no such person. */
  private async readPersonNode(read: () => Promise<PcoResponse>): Promise<PcoNode | null> {
    let json: PcoResponse;
    try {
      json = await read();
    } catch (err) {
      if (err instanceof PcoNotFoundError) return null;
      throw err;
    }
    return (Array.isArray(json.data) ? json.data[0] : json.data) ?? null;
  }

  /**
   * Every person carrying a prep tag ("Capsule: ...", "IEMs: ..."), read tag-first.
   *
   * 1 request for the tag groups, plus one per PERSON group for its tags, plus one
   * per tag whose name matches the prep pattern for its people (each paginated) --
   * a cost that does not grow with the plan. Reading the other way round is not
   * possible: `include=person.tags` on team members and `where[]` filters on
   * /people are both silently ignored by Planning Center (checked live).
   *
   * Cached on the LONG tier. A failure throws and is NOT cached; PrepTagBook owns
   * the retry floor and the log line.
   */
  async listPersonPrepTags(acct = pcoHttp.account()): Promise<TaggedPeople[]> {
    return this.reads.read(`prep-tags:${acct.appId}`, async () => {
      const read = (url: PcoUrl) => pcoHttp.request(url, acct);
      const rows = (page: PcoPage): PcoNode[] => (Array.isArray(page.data) ? page.data : [page.data]);

      const groupIds: string[] = [];
      await readPcoPages(pcoUrl`/tag_groups?per_page=100`, MAX_PAGES, "pco-tags", read, (page) => {
        for (const g of rows(page)) if (g.attributes?.tags_for === "person") groupIds.push(g.id);
      });

      const prepTags: { id: string; groupId: string; name: string }[] = [];
      for (const groupId of groupIds) {
        await readPcoPages(
          pcoUrl`/tag_groups/${pcoId("tagGroupId", groupId)}/tags?per_page=100`,
          MAX_PAGES,
          "pco-tags",
          read,
          (page) => {
            for (const t of rows(page)) {
              const name = String(t.attributes?.name ?? "");
              if (parsePrepTagName(name)) prepTags.push({ id: t.id, groupId, name });
            }
          },
        );
      }

      const out: TaggedPeople[] = [];
      for (const tag of prepTags) {
        const personIds: string[] = [];
        await readPcoPages(
          pcoUrl`/tag_groups/${pcoId("tagGroupId", tag.groupId)}/tags/${pcoId("tagId", tag.id)}/people?per_page=100`,
          MAX_PAGES,
          "pco-tags",
          read,
          (page) => {
            for (const p of rows(page)) personIds.push(p.id);
          },
        );
        out.push({ tagName: tag.name, personIds });
      }

      return out;
    }, { ttl: TTL_LONG_MS });
  }

  async listTeamMembers(serviceTypeId: string, planId: string, acct = pcoHttp.account()): Promise<TeamMemberDTO[]> {
    return this.reads.read(teamMembersCacheKey(acct.appId, serviceTypeId, planId), async () => {
      const url =
        pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/plans/${pcoId("planId", planId)}/team_members?include=person,team&per_page=100`;
      const json = await pcoHttp.request(url, acct);
      const items = Array.isArray(json.data) ? json.data : [json.data];

      // Included nodes are keyed by type and id: ids are unique per type, so a Person
      // and a Team can share one.
      const includedByTypeId = new Map<string, PcoNode>();
      for (const node of json.included ?? []) {
        includedByTypeId.set(`${node.type}:${node.id}`, node);
      }

      const result: TeamMemberDTO[] = items.map((item) => {
        const personRel = item.relationships?.person?.data;
        const teamRel = item.relationships?.team?.data;

        let personId: string | null = null;
        let photoUrl: string | null = null;
        let teamName: string | null = null;

        if (personRel && !Array.isArray(personRel)) {
          personId = personRel.id;
          // The included Person first, then the photo fields on the team_member row.
          photoUrl = personPhoto(includedByTypeId.get(`Person:${personRel.id}`)?.attributes, item.attributes);
        }

        if (teamRel && !Array.isArray(teamRel)) {
          const teamNode = includedByTypeId.get(`Team:${teamRel.id}`);
          if (teamNode) {
            teamName = teamNode.attributes.name != null ? String(teamNode.attributes.name) : null;
          }
        }

        return {
          id: item.id,
          name: String(item.attributes.name ?? "Unknown"),
          personId,
          photoUrl,
          teamPositionName:
            item.attributes.team_position_name != null
              ? String(item.attributes.team_position_name)
              : null,
          teamName,
          status: String(item.attributes.status ?? "U"),
          notes:
            item.attributes.notes != null && String(item.attributes.notes) !== ""
              ? String(item.attributes.notes)
              : null,
        };
      });

      // Exclude declined team members — they're not serving this plan, so a slot
      // must never resolve to them. PCO `status` is "C" (confirmed), "U"
      // (unconfirmed), or "D" (declined); match leniently in case the API returns
      // the word form.
      const attending = result.filter((m) => {
        const s = m.status.trim().toUpperCase();
        return s !== "D" && s !== "DECLINED";
      });

      return attending;
    }, { ttl: mediumTtlMs });
  }

  async listTeamPositions(serviceTypeId: string, acct = pcoHttp.account()): Promise<TeamPositionDTO[]> {
    return this.reads.read(`team-positions:${acct.appId}:${serviceTypeId}`, async () => {
      // One compound request: teams + their positions via `include=team_positions`
      // (was 1 + N: a teams call, then a positions call PER team). Falls back to the
      // per-team loop if this PCO endpoint doesn't honor the include.
      const teamsUrl = pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/teams?include=team_positions&per_page=100`;
      const teamsJson = await pcoHttp.request(teamsUrl, acct);
      const teams = Array.isArray(teamsJson.data) ? teamsJson.data : [teamsJson.data];

      const positionsById = new Map<string, PcoNode>();
      for (const n of teamsJson.included ?? []) {
        if (n.type === "TeamPosition") positionsById.set(n.id, n);
      }

      const allPositions: TeamPositionDTO[] = [];
      if (positionsById.size > 0) {
        for (const team of teams) {
          const teamName = String(team.attributes.name ?? "Unknown");
          const rel = team.relationships?.team_positions?.data;
          const refs = Array.isArray(rel) ? rel : rel ? [rel] : [];
          for (const ref of refs) {
            const pos = positionsById.get(ref.id);
            if (pos) {
              allPositions.push({ teamId: team.id, teamName, positionName: String(pos.attributes.name ?? "Unknown") });
            }
          }
        }
      } else {
        // Fallback: include not honored — fetch positions per team in parallel.
        await Promise.all(
          teams.map(async (team) => {
            const posUrl = pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/teams/${pcoId("teamId", team.id)}/team_positions?per_page=100`;
            const posJson = await pcoHttp.request(posUrl, acct);
            const positions = Array.isArray(posJson.data) ? posJson.data : [posJson.data];
            for (const pos of positions) {
              allPositions.push({
                teamId: team.id,
                teamName: String(team.attributes.name ?? "Unknown"),
                positionName: String(pos.attributes.name ?? "Unknown"),
              });
            }
          }),
        );
      }

      return allPositions;
    }, { ttl: TTL_LONG_MS });
  }
}

export const pcoServicesApi = new PcoServicesApi();
