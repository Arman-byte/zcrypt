import { assert } from "chai";
import { createRequire } from "module";
import * as path from "path";

// jsdom, React and react-dom are the app's dependencies, installed under app/.
const appRequire = createRequire(path.join(process.cwd(), "app", "package.json"));
const { JSDOM } = appRequire("jsdom");

const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost/" });
// Node 21+ has its own `navigator`, which React is fine with.
Object.assign(globalThis, { window: dom.window, document: dom.window.document });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const React = appRequire("react");
const { act } = React;
const { createRoot } = appRequire("react-dom/client");
const { ErrorBoundary } = appRequire("./src/ui/ErrorBoundary.tsx");

function Broken(): never {
  throw new Error("the vault list came back in a shape this page doesn't know");
}

describe("app error boundary", () => {
  let root: any;
  let container: HTMLElement;
  const quiet = console.error;
  beforeEach(() => {
    container = document.getElementById("root")!;
    root = createRoot(container);
    // React and the boundary both log the caught error; expected here.
    console.error = () => undefined;
  });
  afterEach(() => {
    act(() => root.unmount());
    console.error = quiet;
  });

  it("★ shows what broke, that funds are safe, and that nothing was sent — not a blank page", () => {
    act(() => root.render(React.createElement(ErrorBoundary, { resetKey: "/pools" }, React.createElement(Broken))));
    const text = container.textContent ?? "";
    assert.include(text, "This page stopped working");
    assert.include(text, "the vault list came back in a shape this page doesn't know");
    assert.include(text, "Your funds aren't affected");
    assert.include(text, "nothing about it is sent anywhere");
    assert.include(text, "Try again");
  });

  it("recovers when the route changes", () => {
    const render = (path: string, child: unknown) =>
      act(() => root.render(React.createElement(ErrorBoundary, { resetKey: path }, child)));
    render("/pools", React.createElement(Broken));
    assert.include(container.textContent, "stopped working");
    render("/notes", React.createElement("p", null, "your notes"));
    assert.equal(container.textContent, "your notes");
  });

  it("offers only a reload when it is the whole app that failed", () => {
    act(() => root.render(React.createElement(ErrorBoundary, { whole: true }, React.createElement(Broken))));
    const text = container.textContent ?? "";
    assert.include(text, "The app stopped working");
    assert.notInclude(text, "Try again");
    assert.include(text, "Reload the page");
  });
});
