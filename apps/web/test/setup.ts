import { configure } from "@testing-library/react";

configure({ asyncUtilTimeout: 30_000 });

HTMLDialogElement.prototype.showModal = function showModal() {
  this.open = true;
};
