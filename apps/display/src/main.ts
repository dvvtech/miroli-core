import { mountDisplay } from "./displayApp";
import "./style.css";

const root = document.querySelector<HTMLElement>("#app");
if (root !== null) {
  const app = mountDisplay(root);
  if (import.meta.hot) {
    import.meta.hot.dispose(() => app.destroy());
  }
}
