import { FORM_MASK, isMask } from "@main/services/mask";
import { sameJson } from "@main/services/canonical-json";
import { errorMessage } from "@main/services/errors";
import { METER_RATE_MS } from "@main/services/meter-rate-range";
import { TARGET_NAME_MAX, TARGET_TEXT_MAX, WIRELESS_CONFIG_RULES } from "@main/services/target-list";
import { applyReplyUnlessPushed, invoke as ipc, onNotification } from "../lib/api";
import type { ConfigField } from "@main/types/integrations";
import { useResyncOn } from "@renderer/lib/use-resync-on";
import { useNameDraft } from "@renderer/lib/use-name-draft";
import { useState, useEffect, useRef, type ChangeEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Button,
  Field,
  FieldSet,
  FieldGroup,
  FieldContent,
  FieldLabel,
  FieldDescription,
  Input,
  Select,
  SelectTrigger,
  SelectContent,
  SelectItem,
  SelectValue,
  Switch,
  NumberInput,
  InfoHint,
  toast,
} from "../components/ui";
import { TrashIcon, Loader2Icon, ChevronRightIcon, ChevronDownIcon } from "lucide-react";
import { cn } from "../lib/cn";
import { WIDE_PANEL_ATTR } from "./integration-dialog-size";
import { ConnectionBadge } from "./connection-badge";
import { IntegrationRowList, ListSettingRow } from "./integration-row-list";
import { TestResult, useConnectionTest, type TestOutcome } from "./test-result";
import { IpListField } from "./ip-list-field";
import { isSecretField } from "./integration-number-fields";
import { droppedCredentialNotice } from "../lib/dropped-credentials";
import { logFailure } from "../lib/report-failure";
import { secretInputProps } from "../lib/mask-field";
import type { CertificateChange } from "@main/types/devices";
import { CertificateNotice, CertificateValue, TrustCertificateDialog } from "./spectera-certificate";

// ---- single connection card -------------------------------------------------

/** Where the server pushes the list each save also answers with. */
const CHANGED = "wireless:connections-changed";

interface ConnectionCardProps {
  conn: WirelessConnection;
  providers: IntegrationDescriptor[];
  onUpdate: (connections: WirelessConnection[]) => void;
  onRemove: (connections: WirelessConnection[]) => void;
}

/** A field's draft when it has its own, else `saved`. `in` would find "constructor" on the prototype of a plain object. */
export function draftOr(drafts: Record<string, unknown>, key: string, saved: unknown): unknown {
  return Object.hasOwn(drafts, key) ? drafts[key] : saved;
}

/** `drafts` without `key`'s draft once `sent` is what it holds; the same object when there is nothing to settle. */
export function settleDraft(drafts: Record<string, unknown>, key: string, sent: unknown): Record<string, unknown> {
  if (!Object.hasOwn(drafts, key) || !sameJson(drafts[key], sent)) return drafts;
  const { [key]: _sent, ...rest } = drafts;
  return rest;
}

function ConnectionCard({ conn, providers, onUpdate, onRemove }: ConnectionCardProps) {
  const provider = providers.find((p) => p.id === conn.providerId) ?? null;

  // What the operator has typed and not yet seen saved, by field key. A field shows its draft while it
  // has one and the saved value otherwise, so a save answering never overwrites a field being edited.
  const [drafts, setDrafts] = useState<Record<string, unknown>>({});
  // Another provider is another form: nothing typed for the old one carries over.
  useResyncOn([conn.providerId], () => setDrafts({}));
  const savedValue = (field: ConfigField) => {
    const raw = conn.config[field.key];
    return isSecretField(field) && typeof raw === "string" && raw !== "" ? FORM_MASK : (raw ?? "");
  };
  const shownValue = (field: ConfigField) => draftOr(drafts, field.key, savedValue(field));
  const edit = (key: string, value: unknown) => setDrafts((prev) => ({ ...prev, [key]: value }));
  /** Once a field's save has answered, or failed, show the saved value again, unless more was typed meanwhile. */
  const settled = (key: string, sent: unknown) =>
    setDrafts((prev) => settleDraft(prev, key, sent));

  // A refused rename puts the saved name back, and so does an emptied field (useNameDraft).
  const name = useNameDraft(conn.name, renameConnection);
  const test = useConnectionTest(
    () => ipc<TestOutcome>("wireless:testConnection", { id: conn.id }),
    (err) => logFailure("wireless", "test the connection", err, conn.id),
  );
  const [isRemoving, setIsRemoving] = useState(false);
  const [trustOpen, setTrustOpen] = useState(false);
  // A trust the server took toasts once the connection it reconnects is up,
  // which can be before or after the trust's own reply arrives. Only within a
  // minute of it: a reconnect that failed (a refused password) and came up much
  // later is not the trust's to claim.
  const toastReconnectUntil = useRef(0);
  const connection = useRef(conn.connection);
  useEffect(() => {
    connection.current = conn.connection;
    if (conn.connection !== "connected" || Date.now() > toastReconnectUntil.current) return;
    toastReconnectUntil.current = 0;
    toast.success(`${conn.name}: new certificate trusted. Reconnected.`);
  }, [conn.connection, conn.name]);
  const host = typeof conn.config.host === "string" ? conn.config.host : "";

  // Collapse configured connections by default so the list stays compact — a
  // freshly-added one (no config yet) starts expanded so it's ready to edit.
  const isConfigured = !!provider && provider.configSchema.some((f) => {
    const v = conn.config[f.key];
    return v != null && v !== "" && !(Array.isArray(v) && v.length === 0);
  });
  const [expanded, setExpanded] = useState(!isConfigured);
  // A one-line summary of the configured target (e.g. host) for the collapsed row.
  const summary = provider?.configSchema
    .map((f) => conn.config[f.key])
    .find((v) => typeof v === "string" && v.trim()) as string | undefined;

  /** Save a patch to this connection, and show the list it answers with. */
  const save = (patch: Record<string, unknown>) =>
    applyReplyUnlessPushed(CHANGED, () => ipc<WirelessConnection[]>("wireless:updateConnection", { id: conn.id, patch }), onUpdate);

  /** Resolves false when the rename was refused, after saying so. */
  async function renameConnection(renamed: string): Promise<boolean> {
    try {
      await save({ name: renamed });
      return true;
    } catch (err) {
      toast.error(`Failed to rename: ${errorMessage(err)}`);
      logFailure("wireless", "rename connection", err, conn.id);
      return false;
    }
  }

  async function handleProviderChange(providerId: string) {
    // A Test answers for the device it ran against; a different provider is a different device.
    test.invalidate();
    try {
      const next = await save({ providerId, config: {} });
      // The password was entered for the old device, so the server clears it:
      // see dropped-credentials.ts. Read off the OLD provider's fields, which
      // the new one may not have.
      const after = next.find((c) => c.id === conn.id);
      const dropped = droppedCredentialNotice(conn.name, provider?.configSchema ?? [], conn.config, {}, after?.config, forgotCertificate(after));
      if (dropped) toast.info(dropped);
    } catch (err) {
      toast.error(`Failed to change provider: ${errorMessage(err)}`);
      logFailure("wireless", "change provider", err, conn.id);
    }
  }

  /** `committed` is the number a NumberInput committed; a text field's own draft is read instead. */
  async function handleConfigFieldBlur(key: string, committed?: number) {
    if (!provider) return;
    const field = provider.configSchema.find((f) => f.key === key);
    if (!field) return;

    const v = committed ?? shownValue(field);
    // Skip if password is still masked
    if (isSecretField(field) && typeof v === "string" && isMask(v)) return;

    // A blur on a field left as it was is saved all the same, and is no edit: only a
    // changed one takes down the answer of a Test that ran against the old value.
    if (!sameJson(conn.config[key] ?? "", v)) test.invalidate();
    try {
      // Only this field: the rest of `conn.config` may be from before a save still
      // out, and sending it would put that save's field back as it was.
      const sent = { [key]: v };
      const next = await save({ config: sent });
      // A password left unchanged that comes back empty was cleared by the
      // server because the address moved: see dropped-credentials.ts.
      const after = next.find((c) => c.id === conn.id);
      const dropped = droppedCredentialNotice(conn.name, provider.configSchema, conn.config, sent, after?.config, forgotCertificate(after));
      if (dropped) toast.info(dropped);
    } catch (err) {
      toast.error(`Failed to save: ${errorMessage(err)}`);
      logFailure("wireless", "save a setting", err, `${conn.id} ${key}`);
    } finally {
      settled(key, v);
    }
  }

  /** A number field emptied, or left empty. Saved as "" (the server and the drivers read it as absent and use the
   *  provider's default), and only when the saved value is not already absent: a click in and out of an untouched
   *  field sends nothing. NumberInput reports it on the keystroke and again on blur, hence the guard. */
  async function handleConfigFieldUnset(key: string) {
    edit(key, "");
    if (conn.config[key] == null || conn.config[key] === "") return settled(key, "");
    test.invalidate();
    try {
      await save({ config: { [key]: "" } });
    } catch (err) {
      toast.error(`Failed to save: ${errorMessage(err)}`);
      logFailure("wireless", "save a setting", err, `${conn.id} ${key}`);
    } finally {
      settled(key, "");
    }
  }

  /**
   * A config field that saves AS IT IS EDITED — a select, a list of addresses.
   *
   * One function for both. They were two, byte-identical apart from the value's
   * type annotation and the tag on the console line, so a fix to one (an error
   * that only toasts, a patch shape that changes) reached one control and not the
   * other. The text and number fields are deliberately not here: they save on
   * blur through handleConfigFieldBlur, because a keystroke is not a decision.
   */
  async function handleConfigValueChange(key: string, value: unknown) {
    if (!sameJson(conn.config[key] ?? "", value)) test.invalidate();
    edit(key, value);
    try {
      await save({ config: { [key]: value } });
    } catch (err) {
      toast.error(`Failed to save: ${errorMessage(err)}`);
      logFailure("wireless", "save a setting", err, `${conn.id} ${key}`);
    } finally {
      settled(key, value);
    }
  }

  /** Whether a save forgot the certificate this connection remembered: the
   *  server drops it by the rule that drops the password. */
  function forgotCertificate(after: WirelessConnection | undefined): boolean {
    return conn.certificate != null && after?.certificate == null;
  }

  /** Trust the certificate the dialog showed: its fingerprint goes back with
   *  the request, and the server trusts nothing else. */
  async function trustCertificate(change: CertificateChange) {
    setTrustOpen(false);
    try {
      await ipc("wireless:trustCertificate", { id: conn.id, sha256: change.presentedSha256 });
      if (connection.current === "connected") toast.success(`${conn.name}: new certificate trusted. Reconnected.`);
      else toastReconnectUntil.current = Date.now() + 60_000;
    } catch (err) {
      toast.error(`${conn.name}: ${errorMessage(err)}`);
      logFailure("wireless", "trust the certificate", err, conn.id);
    }
  }

  async function handleEnabledChange(enabled: boolean) {
    try {
      await save({ enabled });
    } catch (err) {
      toast.error(`Failed to ${enabled ? "enable" : "disable"}: ${errorMessage(err)}`);
      logFailure("wireless", enabled ? "enable" : "disable", err, conn.id);
    }
  }

  async function handleRemove() {
    setIsRemoving(true);
    try {
      await applyReplyUnlessPushed(CHANGED, () => ipc<WirelessConnection[]>("wireless:removeConnection", { id: conn.id }), onRemove);
    } catch (err) {
      toast.error(`Failed to remove: ${errorMessage(err)}`);
      logFailure("wireless", "remove", err, conn.id);
      setIsRemoving(false);
    }
  }

  // Render schema but intercept select and ip-list with immediate-save handlers
  function renderConfigFields() {
    if (!provider || provider.configSchema.length === 0) return null;

    return (
      <FieldSet>
        <FieldGroup>
          {provider.configSchema.map((field) => {
            const value = shownValue(field);

            return (
              <Field key={field.key} orientation="horizontal">
                <FieldContent>
                  <FieldLabel className="flex items-center gap-1.5">
                    {field.label}
                    {field.help && <InfoHint>{field.help}</InfoHint>}
                  </FieldLabel>
                  {field.placeholder && (
                    <FieldDescription>{field.placeholder}</FieldDescription>
                  )}
                </FieldContent>

                {field.type === "select" ? (
                  <Select
                    value={typeof value === "string" ? value : ""}
                    onValueChange={(v: string) => handleConfigValueChange(field.key, v)}
                  >
                    <SelectTrigger className="w-44">
                      <SelectValue placeholder="Select…" />
                    </SelectTrigger>
                    <SelectContent>
                      {(field.options ?? []).map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : field.type === "ip-list" ? (
                  <IpListField
                    value={Array.isArray(value) ? (value as string[]) : []}
                    onChange={(v) => handleConfigValueChange(field.key, v)}
                    placeholder={field.placeholder}
                  />
                ) : field.type === "number" ? (
                  <NumberInput
                    // An unset field is EMPTY and shows its placeholder (2202, 4): every number a provider asks
                    // for here falls back to its own default when absent, so blank is a real answer, and a 0 in
                    // the box read as a setting and hid the default. NumberInput renders `null` as empty only
                    // for a caller that passes `onUnset`.
                    //
                    // A stepper press from the empty box still commits a real number (NumberInput's own rule).
                    value={typeof value === "number" && Number.isFinite(value) ? value : null}
                    placeholder={field.placeholder}
                    onUnset={() => handleConfigFieldUnset(field.key)}
                    // The number, not String(n): the next blur writes this
                    // straight into the connection's config, and a stringified
                    // port is not what the provider is typed to read.
                    onChange={(n) => edit(field.key, n)}
                    onCommit={(n) => handleConfigFieldBlur(field.key, n)}
                    min={field.min}
                    max={field.max}
                    className="w-44"
                    aria-label={field.label}
                  />
                ) : (
                  <Input
                    type={field.type === "password" ? "password" : "text"}
                    // A stored password is the mask in the draft: shown as the placeholder of an empty field.
                    {...(isSecretField(field)
                      ? secretInputProps(value, field.placeholder ?? "", (v) => edit(field.key, v))
                      : { value: typeof value === "string" || typeof value === "number" ? String(value) : "", placeholder: field.placeholder ?? "" })}
                    onChange={(e: ChangeEvent<HTMLInputElement>) =>
                      edit(field.key, e.target.value)
                    }
                    onBlur={() => handleConfigFieldBlur(field.key)}
                    maxLength={WIRELESS_CONFIG_RULES[field.key] === "string" ? TARGET_TEXT_MAX : undefined}
                    className="w-44"
                  />
                )}
              </Field>
            );
          })}
          {/* Spectera only: the server sends `certificate` for a provider that remembers one. */}
          {conn.certificate !== undefined && (
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel>Certificate</FieldLabel>
                <FieldDescription>Remembered on the first connection. A different one is refused before the password is sent.</FieldDescription>
              </FieldContent>
              <CertificateValue certificate={conn.certificate} change={conn.certificateChange ?? null} />
            </Field>
          )}
        </FieldGroup>
      </FieldSet>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {/* Header: collapse toggle + name input + provider select + enable + remove.
          Six controls totalling ~560px, so it wraps under sm rather than
          overflowing: measured at 390px it was 12px too wide for the dialog body
          and scrolled it sideways. The spacer below is hidden once wrapped, or
          it takes a whole line to itself. */}
      <div className="flex items-center gap-2 max-sm:flex-wrap">
        <Button
          variant="transparent"
          size="small"
          iconOnly
          onClick={() => setExpanded((v) => !v)}
          aria-label={expanded ? "Collapse" : "Expand"}
        >
          {expanded ? (
            <ChevronDownIcon className="size-4 text-gray-9" />
          ) : (
            <ChevronRightIcon className="size-4 text-gray-9" />
          )}
        </Button>
        <Input
          value={name.draft}
          onChange={(e: ChangeEvent<HTMLInputElement>) => name.setDraft(e.target.value)}
          onBlur={name.commit}
          maxLength={TARGET_NAME_MAX}
          placeholder="Connection name"
          className="w-36 min-w-0"
          aria-label="Connection name"
        />

        <Select value={conn.providerId} onValueChange={handleProviderChange}>
          <SelectTrigger className="w-40">
            <SelectValue placeholder="Select provider…" />
          </SelectTrigger>
          <SelectContent>
            {providers.map((p) => (
              <SelectItem key={p.id} value={p.id}>
                {p.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <div className="flex-1 min-w-0 max-sm:hidden" />

        <ConnectionBadge
          connection={conn.connection}
          message={conn.certificateChange ? "Certificate changed" : conn.message}
          cause={conn.certificateChange ? null : conn.cause}
        />
        <Switch
          checked={conn.enabled}
          onCheckedChange={handleEnabledChange}
          aria-label={`Enable ${conn.name}`}
        />

        <Button
          variant="transparent"
          size="small"
          iconOnly
          onClick={handleRemove}
          disabled={isRemoving}
          aria-label="Remove connection"
        >
          {isRemoving ? (
            <Loader2Icon className="size-3.5 text-gray-9 animate-spin" />
          ) : (
            <TrashIcon className="size-3.5 text-red-10" />
          )}
        </Button>
      </div>

      {/* Shown collapsed too: the connection is down until someone acts on it. */}
      {conn.certificateChange && <CertificateNotice host={host} onTrust={() => setTrustOpen(true)} />}
      <TrustCertificateDialog
        change={conn.certificateChange ?? null}
        host={host}
        open={trustOpen}
        onCancel={() => setTrustOpen(false)}
        onTrust={trustCertificate}
      />

      {expanded ? (
        <>
          {/* Type-specific config */}
          {renderConfigFields()}

          {/* Test row */}
          <div className="flex items-center gap-2">
            <Button variant="transparent" size="small" onClick={test.test} disabled={test.testing}>
              {test.testing ? <Loader2Icon className="size-3.5 text-gray-9 animate-spin" /> : null}
              Test
            </Button>
            {test.result !== null && <TestResult result={test.result} />}
            {conn.message && !test.result && (
              <span className="text-caption1 text-gray-9">{conn.message}</span>
            )}
          </div>
        </>
      ) : (
        summary && <span className="pl-9 text-caption2 text-gray-9">{summary}</span>
      )}
    </div>
  );
}

// ---- main export ------------------------------------------------------------

interface WirelessConnectionsPanelProps {
  className?: string;
}

export function WirelessConnectionsPanel({ className }: WirelessConnectionsPanelProps) {
  const queryClient = useQueryClient();

  const providersQuery = useQuery({
    queryKey: ["wireless:listProviders"],
    queryFn: () => ipc<IntegrationDescriptor[]>("wireless:listProviders"),
    retry: 1,
  });
  const connectionsQuery = useQuery({
    queryKey: ["wireless:listConnections"],
    queryFn: () => ipc<WirelessConnection[]>("wireless:listConnections"),
    retry: 1,
  });

  const providers = providersQuery.data ?? [];
  const connections = connectionsQuery.data ?? [];
  const isLoading = providersQuery.isLoading || connectionsQuery.isLoading;
  const loadError = providersQuery.error ?? connectionsQuery.error;
  function retryLoad() {
    void providersQuery.refetch();
    void connectionsQuery.refetch();
  }

  // Global polling/metering interval (ms), applied to all wireless gear.
  const { data: meterData } = useQuery({
    queryKey: ["wireless:getMeterRate"],
    queryFn: () => ipc<{ ms: number }>("wireless:getMeterRate"),
  });
  // A NUMBER, the same as the OSC panel's feedback port beside it. It was held
  // as a string, read back with parseInt in one place and `Number(x) || 0` in
  // another, and re-stringified to set it — four conversions for a field whose
  // only control is a NumberInput that deals in numbers at both ends.
  const [meterInput, setMeterInput] = useState(1000);
  useResyncOn([meterData], () => {
    if (meterData) setMeterInput(meterData.ms);
  });

  async function commitMeterRate(ms: number) {
    // No range check: the bound NumberInput declares the server's own range and
    // clamps before it calls onChange, so a number outside that range cannot
    // reach this state — not by typing, not by a stepper press. (The server still
    // takes a fraction and keeps its whole part.)
    if (ms === meterData?.ms) return;
    try {
      const next = await ipc<{ ms: number }>("wireless:setMeterRate", { ms });
      queryClient.setQueryData(["wireless:getMeterRate"], next);
      setMeterInput(next.ms);
      toast.success(`Polling interval set to ${next.ms} ms`);
    } catch (err) {
      toast.error(`Failed to set polling interval: ${errorMessage(err)}`);
      logFailure("wireless", "set polling interval", err);
      // The rate stored NOW, as the cache holds it at this moment: another save may have
      // landed while this one was out, and `meterData` is from when this one started.
      setMeterInput(queryClient.getQueryData<{ ms: number }>(["wireless:getMeterRate"])?.ms ?? 1000);
    }
  }

  // Live updates from backend
  useEffect(() => {
    const unsub = onNotification(
      CHANGED,
      (payload: unknown) => {
        queryClient.setQueryData(["wireless:listConnections"], payload as WirelessConnection[]);
        // Also invalidate the channels list so slot editor stays in sync
        queryClient.invalidateQueries({ queryKey: ["wireless:listChannels"] });
      },
    );
    return unsub;
  }, [queryClient]);

  function applyUpdate(next: WirelessConnection[]) {
    queryClient.setQueryData(["wireless:listConnections"], next);
    queryClient.invalidateQueries({ queryKey: ["wireless:listChannels"] });
  }

  async function handleAdd() {
    try {
      await applyReplyUnlessPushed(CHANGED, () => ipc<WirelessConnection[]>("wireless:addConnection", {}), applyUpdate);
    } catch (err) {
      toast.error(`Failed to add connection: ${errorMessage(err)}`);
      logFailure("wireless", "add connection", err);
    }
  }

  // Polling-interval control — shown above the connection list regardless of state.
  const meterRateField = (
    <ListSettingRow title="Polling interval" hint="How often all wireless gear is queried for status.">
      <NumberInput
        value={meterInput}
        onChange={setMeterInput}
        onCommit={commitMeterRate}
        step={100}
        min={METER_RATE_MS.min}
        max={METER_RATE_MS.max}
        suffix="ms"
        className="w-44"
        aria-label="Polling interval in milliseconds"
      />
    </ListSettingRow>
  );

  const body = (
    <IntegrationRowList
      rows={connections}
      rowKey={(c) => c.id}
      renderRow={(conn) => <ConnectionCard conn={conn} providers={providers} onUpdate={applyUpdate} onRemove={applyUpdate} />}
      loading={isLoading}
      error={loadError}
      onRetry={retryLoad}
      noun="wireless connections"
      logTag="wireless"
      empty={{ title: "No wireless connections", hint: "Add a connection to monitor wireless microphone status." }}
      addLabel="Add connection"
      onAdd={handleAdd}
    />
  );

  return (
    // Name + provider + host + status + switch + delete is ~560px of row that
    // cannot wrap, so this panel's dialog takes the wide variant. The marker is
    // what integration-dialog-size.test.tsx reads off the rendered page, so the
    // width and the panel cannot drift apart.
    <div className={cn("flex flex-col gap-0", className)} {...{ [WIDE_PANEL_ATTR]: "" }}>
      {meterRateField}
      {body}
    </div>
  );
}
