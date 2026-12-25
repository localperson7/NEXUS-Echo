import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { getTone } from "./lib/theme";

getTone(); // the chosen room is on the page before the first paint
const root = document.getElementById("root");
if (!root) throw new Error("#root not found");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
