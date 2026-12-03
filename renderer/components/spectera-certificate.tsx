// spectera-certificate.tsx — the certificate a Spectera connection remembers, on its card.
//
// Three pieces, drawn as the approved mockup draws them: the Certificate row
// (the last field before Test), the notice shown while the base station presents
// a certificate for another key, and the dialog that asks before trusting it.
// The server decides everything; these only show what it reports and send the
// fingerprint the operator saw back with Trust. See docs/integrations/wireless.md.

import { useState } from "react";
import { AlertDialog as AlertDialogPrimitive } from "radix-ui";
import { AlertTriangleIcon } from "lucide-react";

import type { CertificateChange } from "@main/types/devices";
import { Button, CONFIRM_CONTENT, CONFIRM_OVERLAY } from "./ui";
import { formatDate } from "../lib/clock-format";
import { cn } from "../lib/cn";

type Remembered = { sha256: string; trustedAt: string };

/** "4F:2A:91:5C…0C:7E": the first four bytes and the last two. */
export function shortFingerprint(sha256: string): string {
  return `${sha256.slice(0, 11)}…${sha256.slice(-5)}`;
}

/** "14 Sep 2026", in the app's zone and the browser's word order. */
function day(iso: string): string {
  return formatDate(iso, { day: "numeric", month: "short", year: "numeric" });
}

const MONO = "font-mono tabular-nums";

/**
 * The Certificate row's value: what is remembered, or that nothing is yet; while
 * the base station presents another, the remembered one and the one presented.
 */
export function CertificateValue({ certificate, change }: { certificate: Remembered | null; change: CertificateChange | null }) {
  const [showFull, setShowFull] = useState(false);
  if (!certificate) {
    // A change with nothing remembered: the remembered one could not be read.
    return (
      <div className="flex min-w-0 flex-col items-end gap-0.5 text-right">
        <span className="text-caption1 text-fg-muted">{change ? "Remembered certificate unreadable" : "Not remembered yet"}</span>
        {change ? (
          <span className="text-caption2 text-fg-subtle">
            Presented now: <span className={cn(MONO, "text-fg-muted")}>{shortFingerprint(change.presentedSha256)}</span>
          </span>
        ) : (
          <span className="text-caption2 text-fg-subtle">Remembered on the next connection</span>
        )}
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col items-end gap-0.5 text-right">
      <span className={cn(MONO, "text-caption1 text-fg")}>SHA-256 {shortFingerprint(certificate.sha256)}</span>
      {change ? (
        <span className="text-caption2 text-fg-subtle">
          Presented now: <span className={cn(MONO, "text-fg-muted")}>{shortFingerprint(change.presentedSha256)}</span>
        </span>
      ) : (
        <span className="text-caption2 text-fg-subtle">
          Trusted since <span className={cn(MONO, "text-fg-muted")}>{day(certificate.trustedAt)}</span>
        </span>
      )}
      {showFull && <span className={cn(MONO, "max-w-[26ch] break-all text-right text-caption2 leading-4 text-fg-muted")}>{certificate.sha256}</span>}
      <Button variant="transparent" size="small" onClick={() => setShowFull((v) => !v)}>
        {showFull ? "Hide full" : "Show full"}
      </Button>
    </div>
  );
}

/** The danger notice shown, collapsed or expanded, while another key is presented. */
export function CertificateNotice({ host, onTrust }: { host: string; onTrust: () => void }) {
  return (
    <div role="alert" className="flex items-start gap-2.5 rounded-[10px] border border-danger-9/30 bg-danger-9/10 px-3 py-2.5">
      <AlertTriangleIcon aria-hidden="true" className="mt-px size-4 shrink-0 text-danger-11" />
      <div className="min-w-0 flex-1">
        <p className="text-footnote font-semibold text-fg">This base station's certificate changed</p>
        <p className="mt-0.5 max-w-[62ch] text-caption1 text-fg-muted">
          Stage Utility stopped before sending the API password. A factory reset gives a base station a new certificate. So
          does a different base station at <span className={MONO}>{host}</span>, or another device answering there. Its packs
          show offline until the remembered base station answers again or you trust the new certificate.
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button variant="filled" size="small" onClick={onTrust}>
            Trust the new certificate…
          </Button>
        </div>
      </div>
    </div>
  );
}

function Fingerprint({ label, date, sha256, presented }: { label: string; date: string; sha256: string; presented?: boolean }) {
  return (
    <div className={cn("rounded-lg border px-3 py-2.5", presented ? "mt-2 border-accent/45" : "border-line")}>
      <div className="flex justify-between gap-2 text-caption2 font-semibold uppercase tracking-[.06em] text-fg-subtle">
        <span>{label}</span>
        <span className={cn(MONO, "font-normal normal-case tracking-normal")}>{date}</span>
      </div>
      {sha256 ? (
        <div className={cn(MONO, "mt-1.5 break-all text-caption1 leading-[18px] text-fg")}>{sha256}</div>
      ) : (
        <div className="mt-1.5 text-caption1 leading-[18px] text-fg-muted">Unreadable</div>
      )}
    </div>
  );
}

/**
 * Asks before trusting the presented certificate: the app's confirm dialog,
 * widened for two fingerprints. Cancel has the focus when it opens.
 */
export function TrustCertificateDialog({
  change,
  host,
  open,
  onCancel,
  onTrust,
}: {
  change: CertificateChange | null;
  host: string;
  open: boolean;
  onCancel: () => void;
  onTrust: (change: CertificateChange) => void;
}) {
  return (
    <AlertDialogPrimitive.Root open={open && change !== null} onOpenChange={(o) => !o && onCancel()}>
      <AlertDialogPrimitive.Portal>
        <AlertDialogPrimitive.Overlay className={CONFIRM_OVERLAY} />
        <AlertDialogPrimitive.Content className={cn(CONFIRM_CONTENT, "max-w-[440px]")}>
          {change && (
            <>
              <AlertDialogPrimitive.Title className="mb-1 text-subheadline font-semibold text-fg">Trust the new certificate?</AlertDialogPrimitive.Title>
              <AlertDialogPrimitive.Description className="mb-4 text-caption1 text-fg-muted">
                Stage Utility will send the API password to whatever presents this certificate. Trust it only if you know why it
                changed, such as a factory reset or a replaced base station.
              </AlertDialogPrimitive.Description>
              <Fingerprint label="Trusted until now" date={change.rememberedAt ? `since ${day(change.rememberedAt)}` : ""} sha256={change.rememberedSha256} />
              <Fingerprint label="Presented now" date={`issued ${day(change.presentedValidFrom)}`} sha256={change.presentedSha256} presented />
              <p className="mt-3 border-l-2 border-line-strong pl-2.5 text-caption1 text-fg-muted">
                Stage Utility cannot tell a reset base station from another device at this address. If nobody reset or replaced it,
                find out what is answering at <span className={MONO}>{host}</span> before you trust it.
              </p>
              <div className="mt-4 flex justify-end gap-2">
                <AlertDialogPrimitive.Cancel asChild>
                  <Button variant="filled" size="medium">
                    Cancel
                  </Button>
                </AlertDialogPrimitive.Cancel>
                <AlertDialogPrimitive.Action asChild>
                  <Button variant="accent" size="medium" onClick={() => onTrust(change)}>
                    Trust and reconnect
                  </Button>
                </AlertDialogPrimitive.Action>
              </div>
            </>
          )}
        </AlertDialogPrimitive.Content>
      </AlertDialogPrimitive.Portal>
    </AlertDialogPrimitive.Root>
  );
}
