import { configure } from "@testing-library/react";

configure({ asyncUtilTimeout: 30_000 });

HTMLDialogElement.prototype.showModal = function showModal() {
  this.open = true;
};

HTMLDialogElement.prototype.close = function close() {
  this.open = false;
  this.dispatchEvent(new Event("close"));
};
