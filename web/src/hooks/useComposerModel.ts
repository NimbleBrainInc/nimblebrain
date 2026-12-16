import { useEffect, useMemo, useState } from "react";
import { type PickerModel, toPickerModels } from "../components/ModelPicker";
import { useChatConfigContext, useChatContext } from "../context/ChatContext";

/**
 * What a composer's model control states and offers, for the panel's open
 * conversation. Every composer that sends into that conversation (the chat
 * panel's, the overview's) reads it here, so they agree on what a send would
 * use. The pre-send choice is each composer's own.
 */
export function useComposerModel() {
  const { conversationId, conversationMeta } = useChatContext();
  const { availableModels, newConversationModel, runsOn } = useChatConfigContext();
  const all = useMemo(() => toPickerModels(availableModels), [availableModels]);
  // A runtime that brings its own model offers its agent's models, if any, in
  // place of the catalog's, which no turn on it would use.
  const offered = useMemo<PickerModel[]>(
    () =>
      runsOn
        ? (runsOn.models ?? []).map((m) => ({
            id: m.id,
            name: m.name,
            provider: m.id.includes(":") ? m.id.slice(0, m.id.indexOf(":")) : runsOn.title,
          }))
        : all,
    [runsOn, all],
  );
  const [pendingModel, setPendingModel] = useState<string | undefined>(undefined);

  // Cleared once a conversation exists, because the binding is then what the
  // control states and a leftover choice would contradict it. Deliberately not
  // cleared when the id goes null: that is a fresh conversation, and the
  // bound-state menu starts one precisely so a chosen model can carry into it.
  useEffect(() => {
    if (conversationId) setPendingModel(undefined);
  }, [conversationId]);

  const boundModel = conversationId ? conversationMeta?.model : undefined;
  const pinned = conversationMeta?.pinned === true;
  // A conversation created before the binding existed carries no model, and
  // the runtime resolves its turns from current config instead — which means a
  // model named here would actually take effect on it, mid-conversation. There
  // is nothing true for the control to state and nothing safe for it to offer,
  // so it shows nothing. On a runtime with its own model, a conversation whose
  // model was not picked runs on that runtime's model, not its binding, and one
  // bound to a model its agent does not offer is not one of the picker's
  // choices; the control shows nothing for either, and the label names the
  // model the turns run on.
  const bindingUnknown =
    Boolean(conversationId) &&
    (!boundModel ||
      (runsOn !== undefined && (!pinned || !offered.some((m) => m.id === boundModel))));

  const defaultModel = runsOn ? offered[0]?.id : newConversationModel;

  return {
    models: bindingUnknown ? [] : offered,
    runsOn,
    boundModel,
    defaultModel,
    pendingModel,
    setPendingModel,
  };
}
