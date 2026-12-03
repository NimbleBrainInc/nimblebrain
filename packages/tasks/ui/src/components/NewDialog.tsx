import { useId, useState } from "react";
import { Modal } from "./Modal.tsx";
import { describedTemplate, type Template } from "./templates.ts";

/**
 * New, as one question: a sentence goes to the agent in chat, which asks for
 * what it needs and saves the task. The full form is a link away and keeps
 * what was typed.
 */
export function NewDialog({
  onDescribe,
  onCreate,
  onClose,
}: {
  onDescribe: (sentence: string) => void;
  onCreate: (template?: Template) => void;
  onClose: () => void;
}) {
  const id = useId();
  const [text, setText] = useState("");
  const sentence = text.trim();

  function submit() {
    if (!sentence) return;
    onDescribe(sentence);
    onClose();
  }

  function openForm() {
    onClose();
    onCreate(sentence ? describedTemplate(sentence) : undefined);
  }

  // No <form>: the host's sandbox withholds allow-forms, so a submit is
  // blocked before any handler runs. Enter and the button call `submit`.
  return (
    <Modal title="What should run, and when?" onClose={onClose} wide>
      <label className="sr-only" htmlFor={`${id}-say`}>
        What should run, and when?
      </label>
      <textarea
        id={`${id}-say`}
        className="new-input"
        rows={4}
        value={text}
        placeholder="Every Monday at 8, review the pipeline and email me"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
      />
      <div className="new-foot">
        <button type="button" className="link-btn new-form-link" onClick={openForm}>
          Use the full form
        </button>
        <span className="new-actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={!sentence} onClick={submit}>
            Set it up
          </button>
        </span>
      </div>
    </Modal>
  );
}
