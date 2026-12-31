import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import RakutenCsvExtensionApp from "./RakutenCsvExtensionApp";
import '../styles/tailwind.css';

console.log("楽天証券CSV拡張機能のポップアップが読み込まれました");

const root = document.getElementById("root");
if (!root) {
    throw new Error("Root element not found");
}

root.id = 'crx-popup-root';

const fitPopupHeight = () => {
  const height = window.innerHeight;
  if (root.offsetHeight <= height) return;

  // 中身の高さをブラウザに反映させ、窓が広がらなかった場合だけ一覧を縮める。
  requestAnimationFrame(() => {
    if (window.innerHeight === height && root.offsetHeight > height) {
      root.style.setProperty('--popup-height-limit', `${height}px`);
    }
  });
};

new ResizeObserver(fitPopupHeight).observe(root);
window.addEventListener('resize', () => {
  root.style.removeProperty('--popup-height-limit');
  fitPopupHeight();
});

createRoot(root).render(
    <StrictMode>
        <RakutenCsvExtensionApp />
    </StrictMode>
);
