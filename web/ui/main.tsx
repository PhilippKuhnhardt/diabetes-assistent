// The dialogs of the page (meal chat, a saved entry's card, "+"), opened through the small openers
// exported here (mealChat, entryCard, quickAdd).

import { type ComponentProps, render, type VNode } from "preact";
import { MealChat } from "./agent-chat.tsx";
import { EntryCard } from "./entry-card.tsx";
import { QuickAdd } from "./quick-add.tsx";

// A component shown in a <dialog>: open() mounts it fresh and shows the dialog, close() unmounts it
// (which also stops what it runs, e.g. a recording) and closes the dialog. Esc closes the same way.
// `mayClose()` is asked first when Esc or the back gesture closes it; false keeps it open.
function dialogHost(id: string, onClosed = () => {}, closeOnBackdrop = false, mayClose = () => true) {
  const node = () => document.getElementById(id) as HTMLDialogElement;
  function close() {
    render(null, node());
    if (node().open) node().close();
    onClosed();
  }
  function show(vnode: VNode) {
    render(null, node());
    render(vnode, node());
    if (!node().open) node().showModal();
  }
  document.addEventListener("DOMContentLoaded", () => {
    node().addEventListener("cancel", event => {
      event.preventDefault();
      if (mayClose()) close();
    });
    // A tap beside the sheet (on the backdrop, which belongs to the dialog itself) closes it.
    if (closeOnBackdrop)
      node().addEventListener("click", event => {
        if (event.target === node()) close();
      });
  });
  return { show, close, isOpen: () => node().open };
}

// The open chat's own check before it closes (unsent words, photos or an answer not taken over).
const chatGuard = { check: () => true };
const chat = dialogHost(
  "agent-dialog",
  () => {
    chatGuard.check = () => true;
  },
  false,
  () => chatGuard.check(),
);
type ChatOptions = Omit<ComponentProps<typeof MealChat>, "guard" | "onClose">;
export const mealChat = {
  open: (options: ChatOptions) =>
    chat.show(
      <MealChat
        {...options}
        guard={chatGuard}
        onClose={chat.close}
        fire={
          options.fire && {
            options: options.fire.options,
            onFired: () => {
              chat.close();
              options.fire?.onFired();
            },
          }
        }
        onApply={result => {
          options.onApply(result);
          chat.close();
        }}
      />,
    ),
  close: chat.close,
};

let cardClosed = () => {};
// The open card's own check before it closes (changes not saved yet).
const cardGuard = { check: () => true };
const card = dialogHost(
  "edit-dialog",
  () => {
    cardGuard.check = () => true;
    cardClosed();
  },
  false,
  () => cardGuard.check(),
);
// onClosed runs whenever the card goes away.
type CardOptions = Omit<ComponentProps<typeof EntryCard>, "guard" | "onClose"> & { onClosed?: () => void };
export const entryCard = {
  open: (options: CardOptions) => {
    cardClosed = options.onClosed || (() => {});
    card.show(<EntryCard key={options.item.id} {...options} guard={cardGuard} onClose={card.close} />);
  },
  close: card.close,
  isOpen: card.isOpen,
};

const add = dialogHost("add-dialog", () => {}, true);
type AddOptions = Pick<ComponentProps<typeof QuickAdd>, "hints" | "onChoose">;
export const quickAdd = {
  open: (options: AddOptions) =>
    add.show(
      <QuickAdd
        hints={options.hints}
        onClose={add.close}
        onChoose={kind => {
          add.close();
          options.onChoose(kind);
        }}
      />,
    ),
  close: add.close,
};
