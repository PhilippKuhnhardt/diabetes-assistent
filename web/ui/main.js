// The dialogs of the page (meal chat, a saved entry's card, "+"), opened through the small openers
// exported here (mealChat, entryCard, quickAdd).

import { MealChat } from "./agent-chat.js";
import { EntryCard } from "./entry-card.js";
import { html, render } from "./html.js";
import { QuickAdd } from "./quick-add.js";

// A component shown in a <dialog>: open() mounts it fresh and shows the dialog, close() unmounts it
// (which also stops what it runs, e.g. a recording) and closes the dialog. Esc closes the same way.
// `mayClose()` is asked first when Esc or the back gesture closes it; false keeps it open.
function dialogHost(id, onClosed = () => {}, closeOnBackdrop = false, mayClose = () => true) {
  const node = () => document.getElementById(id);
  function close() {
    render(null, node());
    if (node().open) node().close();
    onClosed();
  }
  function show(vnode) {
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
// options: { info, eventId, sessionId, initialText, previousCarbs, context() -> {at, placeId}, draftKey, onApply }
export const mealChat = {
  open: options =>
    chat.show(html`<${MealChat} ...${options} guard=${chatGuard} onClose=${chat.close}
    onApply=${result => {
      options.onApply(result);
      chat.close();
    }} />`),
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
// options: see EntryCard; onClosed runs whenever the card goes away.
export const entryCard = {
  open: options => {
    cardClosed = options.onClosed || (() => {});
    card.show(html`<${EntryCard} key=${options.item.id} ...${options} guard=${cardGuard} onClose=${card.close} />`);
  },
  close: card.close,
  isOpen: card.isOpen,
};

const add = dialogHost("add-dialog", () => {}, true);
// options: { hints: {meal, correction, carbs, exercise, basal}, onChoose(kind) }
export const quickAdd = {
  open: options =>
    add.show(html`<${QuickAdd} hints=${options.hints} onClose=${add.close}
    onChoose=${kind => {
      add.close();
      options.onChoose(kind);
    }} />`),
  close: add.close,
};
