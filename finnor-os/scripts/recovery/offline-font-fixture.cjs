/** Offline visual-only font fixture for the disposable employee recovery check.
 * Next's font test hook reads this map. The actual LoginForm, Work Desk,
 * ArtifactCanvas and application routes are unchanged. This fixture substitutes
 * the repository's Satoshi bytes for Google font downloads; it is not a claim
 * that Google Fonts is available after recovery.
 */
const { resolve } = require("node:path");
const file = resolve(__dirname, "../../../public/fonts/Satoshi-Regular.woff2");
const face = (family, weight) => `/* latin */
@font-face {
  font-family: '${family}';
  font-style: normal;
  font-weight: ${weight};
  font-display: swap;
  src: url(${file}) format('woff2');
}`;
module.exports = {
  "https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@500&display=swap": face("IBM Plex Mono", "500"),
  "https://fonts.googleapis.com/css2?family=Manrope:wght@200..800&display=swap": face("Manrope", "200 800"),
  "https://fonts.googleapis.com/css2?family=Outfit:wght@100..900&display=swap": face("Outfit", "100 900"),
};
