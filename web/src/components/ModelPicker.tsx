import { Check, ChevronDown } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ProviderIcon } from "./ProviderIcon";

/**
 * The model control in the composer's action row.
 *
 * A conversation is bound to one model when it is created and keeps it for
 * life, so this control has two states and the difference between them is the
 * whole point:
 *
 * - **Before the first message** it is a picker. What you choose becomes the
 *   binding.
 * - **After** it is the same words in the same place, and its menu offers the
 *   only thing that can actually change the model — a new conversation.
 *
 * A control that simply stopped working would read as broken. One that answers
 * the question and offers the real next step stays useful without pretending
 * the binding can move.
 */

export interface PickerModel {
  /** Qualified `provider:model-id` — what goes on the wire and into the pin. */
  id: string;
  /** Catalog name, e.g. "Claude Sonnet 5". */
  name: string;
  provider: string;
}

/**
 * Short form for the button. A vendor word the product already implies is
 * noise in a row this tight; every other vendor's name carries information
 * ("GPT-4.1", "Gemini 3 Flash") and is left alone.
 */
export function shortModelName(name: string): string {
  return name.replace(/^Claude\s+/, "");
}

/**
 * A dated snapshot id: `claude-opus-4-5-20251101` or `gpt-4o-2024-08-06`.
 * Both vendors date their snapshots; only the separator differs.
 */
const DATED_SNAPSHOT = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

/** The suffix the catalog puts on an alias to distinguish it from its snapshot. */
const LATEST_SUFFIX = / \(latest\)$/;

/**
 * One row per model a person would name.
 *
 * The catalog lists some models twice — an undated id and one or more dated
 * snapshots of it (`claude-opus-4-5` beside `claude-opus-4-5-20251101`,
 * `gpt-4o` beside two 2024 snapshots), identical in cost, limits and
 * capabilities. Operator surfaces offer all of them on purpose, because pinning
 * a fixed snapshot is a real deployment choice. Someone picking a model for one
 * chat is answering a different question, and to them the repeats read as the
 * list being broken.
 *
 * Two independent rules, kept apart because they answer to different things:
 *
 *  - **Collapse** drops a dated snapshot when its undated id is also offered.
 *    Keyed on the id, because that is where the relationship actually lives.
 *    The undated id survives: it exists for every model where dated variants
 *    exist only for some, and it is the form the operator config already
 *    writes, so a pin made here looks like a slot set there.
 *  - **Rename** strips " (latest)" from a survivor that absorbed a snapshot.
 *    The suffix means "newest 4.5 snapshot" but reads as "newest Opus", false
 *    the moment Opus 5 ships — and once its sibling is gone it distinguishes
 *    nothing. Carrying a snapshot's name across instead would be ambiguous the
 *    moment there are two of them.
 *
 * A "(latest)" model that absorbed nothing — `gpt-5.3-chat-latest`, which is
 * its own model beside `gpt-5.3-chat` — keeps its name: there the moving
 * pointer is the whole model, not one name for two.
 */
export function toPickerModels(
  available: Record<string, { id: string; name?: string }[]> | undefined,
): PickerModel[] {
  if (!available) return [];
  return (
    Object.entries(available)
      .flatMap(([provider, models]) => {
        const offered = new Set(models.map((m) => m.id));
        const baseOf = (id: string) => id.replace(DATED_SNAPSHOT, "");
        // A snapshot is a duplicate only when its own undated id is also on
        // offer; alone, it is the only way to name that model.
        const duplicates = (m: { id: string }) =>
          DATED_SNAPSHOT.test(m.id) && offered.has(baseOf(m.id));

        const absorbedASnapshot = new Set(models.filter(duplicates).map((m) => baseOf(m.id)));

        return models
          .filter((m) => !duplicates(m))
          .map((m) => {
            const name = m.name ?? m.id;
            return {
              id: `${provider}:${m.id}`,
              name: absorbedASnapshot.has(m.id) ? name.replace(LATEST_SUFFIX, "") : name,
              provider,
            };
          });
      })
      // Provider first so each vendor's models form one contiguous run the list
      // can head; name within it.
      .sort(
        (a, b) =>
          providerLabel(a.provider).localeCompare(providerLabel(b.provider)) ||
          a.name.localeCompare(b.name),
      )
  );
}

/** What the catalog's provider keys are called in public. */
const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  xai: "xAI",
  nebius: "Nebius",
  greenpt: "GreenPT",
  cloudflare: "Cloudflare",
};

/** Capitalised fallback, so a provider nobody listed still reads as a name. */
function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider.charAt(0).toUpperCase() + provider.slice(1);
}

function matches(m: PickerModel, query: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  return m.name.toLowerCase().includes(q) || m.provider.toLowerCase().includes(q);
}

function Option({
  id,
  model,
  isCurrent,
  bound,
  active,
  onHover,
  onChoose,
}: {
  id: string;
  model: PickerModel;
  isCurrent: boolean;
  bound: boolean;
  active: boolean;
  onHover: () => void;
  onChoose: () => void;
}) {
  return (
    <button
      id={id}
      type="button"
      role="option"
      // Nothing is selected in the bound list: every row there starts a new
      // conversation rather than marking this one.
      aria-selected={isCurrent && !bound}
      // Movement, not entry: filtering the list slides rows under a cursor that
      // never moved, and `mouseenter` would let that steal the highlight from
      // the keyboard.
      onMouseMove={onHover}
      onClick={onChoose}
      className={`w-full text-left px-2 py-1.5 rounded-sm cursor-pointer flex items-baseline justify-between gap-2 ${
        active ? "bg-muted" : ""
      }`}
    >
      <span className="text-xs truncate">{shortModelName(model.name)}</span>
      {isCurrent && !bound && <Check className="size-3.5 shrink-0 text-primary" aria-hidden />}
    </button>
  );
}

export function ModelPicker({
  models,
  selected,
  bound,
  onSelect,
  onNewConversation,
  disabled,
  align = "left",
}: {
  models: PickerModel[];
  /** The model a message sent now would use. */
  selected: string | undefined;
  /** Set once the conversation exists — the binding, which cannot change. */
  bound?: string;
  onSelect: (id: string) => void;
  /** Start a fresh conversation on the given model. */
  onNewConversation?: (id: string) => void;
  disabled?: boolean;
  /** Which edge of the trigger the popover anchors to (`left` for C-Left composer). */
  align?: "left" | "right";
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  // A model id carries `:` and `.`, neither of which is legal unescaped in the
  // id an aria-activedescendant lookup resolves.
  const optionId = (modelId: string) => `${listId}-${modelId.replace(/[^\w-]/g, "_")}`;
  const groupId = (provider: string) => `${listId}-group-${provider.replace(/[^\w-]/g, "_")}`;

  const current = bound ?? selected;
  /**
   * The row that stands for `current`.
   *
   * A pin can name a dated snapshot, because operator config can set one and
   * because this control produced them itself before the list collapsed them.
   * That snapshot's row is its undated one — the same model — so the lookup
   * follows the collapse rather than reporting a model it has no name for.
   */
  const currentRow = useMemo(() => {
    if (!current) return undefined;
    return (
      models.find((m) => m.id === current) ??
      models.find((m) => m.id === current.replace(DATED_SNAPSHOT, ""))
    );
  }, [models, current]);
  // Still nothing when the deployment genuinely no longer offers it — a
  // narrowed policy, a retired model. Show what it is rather than a name that
  // would be wrong.
  const label = currentRow ? shortModelName(currentRow.name) : (current ?? "Model");

  const hits = useMemo(() => models.filter((m) => matches(m, query)), [models, query]);

  /**
   * The rows in provider runs, each carrying its index in `hits` so the
   * keyboard keeps walking one flat list regardless of how it is drawn.
   *
   * `toPickerModels` already orders by provider then name, so a run is just a
   * stretch where the provider does not change.
   */
  const groups = useMemo(() => {
    const out: { provider: string; rows: { model: PickerModel; index: number }[] }[] = [];
    hits.forEach((model, index) => {
      const run = out[out.length - 1];
      if (run?.provider === model.provider) run.rows.push({ model, index });
      else out.push({ provider: model.provider, rows: [{ model, index }] });
    });
    return out;
  }, [hits]);
  /**
   * Whether to head the runs at all — a question about the deployment, not
   * about the query.
   *
   * One provider is the common deployment, and a single header labelling
   * everything names nothing the list does not already imply. Reading this off
   * the filtered rows instead would also make headers appear and disappear as
   * you type, and drop the vendor exactly when a search has narrowed to one.
   */
  const grouped = useMemo(() => new Set(models.map((m) => m.provider)).size > 1, [models]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(0);
    // Focus lands in the field: with a handful of models nobody touches it,
    // and with a long list you are already typing.
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDocMouseDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocMouseDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocMouseDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const choose = useCallback(
    (m: PickerModel) => {
      if (bound) onNewConversation?.(m.id);
      else onSelect(m.id);
      setOpen(false);
    },
    [bound, onNewConversation, onSelect],
  );

  const onSearchKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (hits.length ? (i + 1) % hits.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (hits.length ? (i - 1 + hits.length) % hits.length : 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const m = hits[active];
      if (m) choose(m);
    }
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="listbox"
        title={current}
        // Rests muted and comes up to full contrast on hover, which is the
        // idiom of the two buttons beside it. `bg-muted` on this ground is a
        // few percent of luminance; the text step is what actually reads as
        // "this responds". Staying lit while open keeps the menu anchored to
        // the thing that opened it.
        className={`flex items-center gap-1.5 max-w-[12rem] px-2 py-1 rounded-sm text-xs font-medium cursor-pointer hover:bg-muted hover:text-foreground disabled:cursor-default disabled:opacity-50 transition-colors ${
          open ? "bg-muted text-foreground" : "text-muted-foreground"
        }`}
      >
        {currentRow && <ProviderIcon provider={currentRow.provider} size={13} />}
        <span className="truncate">{label}</span>
        <ChevronDown className="size-3 shrink-0 opacity-60" aria-hidden />
      </button>

      {open && (
        <div
          className={`absolute ${align === "right" ? "right-0" : "left-0"} bottom-full mb-1.5 z-50 w-72 rounded-sm border border-border bg-popover text-popover-foreground shadow-md overflow-hidden`}
        >
          {bound && (
            <p className="border-b border-border px-3 py-2 text-3xs text-muted-foreground">
              This conversation uses <span className="font-medium text-foreground">{label}</span>.
              Start a new one with:
            </p>
          )}
          <div className="border-b border-border p-2">
            {/* The keys are handled here rather than on the popup because
                this is where focus is; the highlight travels as
                aria-activedescendant so the caret never leaves the field. */}
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(0);
              }}
              onKeyDown={onSearchKeyDown}
              placeholder="Search models"
              aria-label="Search models"
              role="combobox"
              aria-expanded
              aria-controls={listId}
              aria-activedescendant={hits[active] ? optionId(hits[active].id) : undefined}
              autoComplete="off"
              spellCheck={false}
              className="w-full bg-transparent border-none outline-none text-xs text-foreground placeholder:text-muted-foreground"
            />
          </div>

          {hits.length === 0 ? (
            <p className="px-2 py-3 text-center text-3xs text-muted-foreground">
              No model matches “{query}”
            </p>
          ) : (
            <div
              id={listId}
              role="listbox"
              aria-label="Models"
              // No padding on the top edge: a sticky child pins to the
              // scrollport, and rows scroll through any padding strip above it
              // — which showed the previous group's last row as a sliver over
              // the header. The grouped list gets its top spacing from the
              // header's own padding instead.
              className={`max-h-64 overflow-y-auto px-1 pb-1 ${grouped ? "" : "pt-1"}`}
            >
              {(grouped
                ? groups
                : [{ provider: "", rows: hits.map((model, index) => ({ model, index })) }]
              ).map((group) => {
                const rows = group.rows.map(({ model, index }) => (
                  <Option
                    key={model.id}
                    id={optionId(model.id)}
                    model={model}
                    isCurrent={model.id === currentRow?.id}
                    bound={Boolean(bound)}
                    active={index === active}
                    onHover={() => setActive(index)}
                    onChoose={() => choose(model)}
                  />
                ));
                // Ungrouped stays exactly the shape it was: options as direct
                // children of the listbox, no wrapper to reason about.
                if (!grouped) return rows;
                return (
                  // biome-ignore lint/a11y/useSemanticElements: options in a listbox group under `role="group"` (the ARIA listbox pattern); a <fieldset> groups form controls and would break the listbox
                  <div key={group.provider} role="group" aria-labelledby={groupId(group.provider)}>
                    {/* Sticky because the list is far taller than its window;
                          without it the group you are reading goes unnamed
                          three rows in. */}
                    <div
                      id={groupId(group.provider)}
                      className="sticky top-0 z-10 flex items-center gap-1.5 bg-popover px-2 pt-2 pb-1 text-3xs uppercase tracking-wide text-muted-foreground"
                    >
                      <ProviderIcon provider={group.provider} size={11} />
                      <span>{providerLabel(group.provider)}</span>
                    </div>
                    {rows}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
