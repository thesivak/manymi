import { JSDOM, VirtualConsole } from "jsdom";

/**
 * DOM pro interakční testy skutečných komponent. Importujte jako PRVNÍ (React i Radix zjišťují
 * přítomnost DOM při načtení modulu). Prostředí zůstává Node, takže tentýž test může volat i
 * skutečné API handlery nad lokální databází. Tichá konzole: jsdom neumí navigaci (`location.assign`).
 */
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/faktury/nova",
  pretendToBeVisual: true,
  virtualConsole: new VirtualConsole(),
});
const { window } = dom;

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.assign(window.HTMLElement.prototype, {
  scrollIntoView() {},
  hasPointerCapture: () => false,
  setPointerCapture() {},
  releasePointerCapture() {},
});

const globals: Record<string, unknown> = {
  window,
  self: window,
  document: window.document,
  ResizeObserver: ResizeObserverStub,
  requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  getComputedStyle: window.getComputedStyle.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
};
const domClass = /^(HTML\w*Element|SVGElement|Node|Element|DocumentFragment|MutationObserver|NodeFilter|(Keyboard|Mouse|Pointer|Focus|Custom)Event)$/;
for (const name of Object.getOwnPropertyNames(window)) {
  if (domClass.test(name)) globals[name] = (window as unknown as Record<string, unknown>)[name];
}
for (const [name, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
Object.defineProperty(window, "ResizeObserver", { value: ResizeObserverStub });
