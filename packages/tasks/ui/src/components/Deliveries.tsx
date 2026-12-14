import { useState } from "react";
import {
  deliveryRows,
  outcomeWords,
  removeManifest,
  targetOf,
  toolWords,
  turnOnManifest,
} from "../lib/deliveries.ts";
import type { DeliverTarget, DeliveryOffer, RunDelivery, TaskDetail } from "../types.ts";
import { toolErrorText } from "../utils.ts";
import { StatusBadge } from "./RunBadge.tsx";
import { Section } from "./Section.tsx";

/** Saves an `update` manifest for the task; resolves once saved, rejects with why not. */
export type SaveDeliver = (manifest: Record<string, unknown>) => Promise<void>;

/** One offer as a switch: on when the task delivers through it. */
function OfferSwitch({
  offer,
  on,
  busy,
  onChange,
}: {
  offer: DeliveryOffer;
  on: boolean;
  busy: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <li className="delivery-row">
      <span className="delivery-what">
        <span className="delivery-label">{offer.label}</span>
        <span className="muted">
          {offer.connector}
          {offer.description ? ` · ${offer.description}` : ""}
        </span>
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={`${offer.label} (${offer.connector})`}
        className={`switch${on ? " on" : ""}`}
        disabled={busy}
        onClick={() => onChange(!on)}
      >
        <span className="switch-track" aria-hidden="true">
          <span className="switch-thumb" />
        </span>
        {on ? "On" : "Off"}
      </button>
    </li>
  );
}

/** A target no offer makes: shown as the call it is, and removable, never edited here. */
function OtherTarget({
  target,
  busy,
  onRemove,
}: {
  target: DeliverTarget;
  busy: boolean;
  onRemove: () => void;
}) {
  return (
    <li className="delivery-row">
      <span className="delivery-what">
        <span className="delivery-label">
          Calls <code>{target.tool}</code> after each run
        </span>
        <span className="muted">Set up in chat. Ask there to change it.</span>
      </span>
      <button type="button" className="btn btn-sm" disabled={busy} onClick={onRemove}>
        Remove
      </button>
    </li>
  );
}

/**
 * Where the task sends its result after each completed run: a switch for each
 * delivery the workspace's connectors offer, and every other target in its
 * `deliver` as the call it makes, which can be removed but is changed only in
 * chat, where the agent can read the tool's schema.
 *
 * `offers` is undefined when the host sends no list; then only the task's own
 * targets are shown.
 */
export function DeliverySection({
  d,
  offers,
  onSave,
}: {
  d: Pick<TaskDetail, "deliver" | "allowedTools">;
  offers: readonly DeliveryOffer[] | undefined;
  /** Absent: the page cannot save, so it shows the targets read-only. */
  onSave?: SaveDeliver;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rows = deliveryRows(d.deliver, offers ?? []);
  const nothing = rows.offers.length === 0 && rows.others.length === 0;

  async function save(manifest: Record<string, unknown>) {
    if (!onSave) return;
    setBusy(true);
    setError(null);
    try {
      await onSave(manifest);
    } catch (err) {
      setError(toolErrorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section title="Delivery">
      <p className="hint card-hint">Where the result goes after each run that completes.</p>
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}
      {nothing && (
        <p className="muted">
          {offers === undefined
            ? "It keeps its results here."
            : "It keeps its results here. No connector in this workspace offers a delivery; ask in chat to send results somewhere."}
        </p>
      )}
      {!nothing && (
        <ul className="delivery-list">
          {rows.offers.map(({ offer, on }) => (
            <OfferSwitch
              key={offer.id}
              offer={offer}
              on={on}
              busy={busy || !onSave}
              onChange={(next) =>
                void save(
                  next ? turnOnManifest(d, offer) : removeManifest(d, targetOf(offer)),
                )
              }
            />
          ))}
          {rows.others.map(({ target, index }) => (
            <OtherTarget
              key={`${index}:${target.tool}`}
              target={target}
              busy={busy || !onSave}
              onRemove={() => void save(removeManifest(d, target))}
            />
          ))}
        </ul>
      )}
    </Section>
  );
}

/** How each of a run's delivery targets ended, one line each; nothing when it had none. */
export function RunDeliveries({
  deliveries,
  offers,
}: {
  deliveries: readonly RunDelivery[] | undefined;
  offers?: readonly DeliveryOffer[];
}) {
  if (!deliveries || deliveries.length === 0) return null;
  return (
    <ul className="run-deliveries" aria-label="Deliveries">
      {deliveries.map((delivery, i) => {
        const o = outcomeWords(delivery);
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: a run's deliveries are recorded once, in the definition's order, and never reorder
          <li key={i} className="run-delivery">
            <StatusBadge tone={o.tone} label={o.word} title={delivery.error} />
            <span>{toolWords(delivery.tool, offers ?? [])}</span>
            {o.why && <span className="muted">{o.why}</span>}
          </li>
        );
      })}
    </ul>
  );
}
