import type { Page } from "playwright-core";
import { targetRows } from "./read-proof";
import { redactComputerValue } from "./redaction";

/** Preserve visible record boundaries before redacting or applying the model
 * window. If the scan ceiling or one target row exceeds budget, refuse proof. */
export async function visibleRecords(page: Page, identifier?: string) {
  const scan = await page.locator("body").evaluate((body) => {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const records: string[] = [];
    let last: Element | null = null, visited = 0, chars = 0;
    while (walker.nextNode()) {
      const text = walker.currentNode;
      const parent = text.parentElement;
      const value = text.textContent?.trim();
      if (++visited > 20000 || chars > 250000) return { records, truncated: true };
      if (!parent || !value || parent.closest("input,textarea,select,[contenteditable],script,style,noscript,template,[hidden],[aria-hidden=true]")) continue;
      if (!parent.checkVisibility({checkOpacity:true, checkVisibilityCSS:true})) continue;
      const range = document.createRange();
      range.selectNodeContents(text);
      if (range.getClientRects().length === 0) continue;
      const block = parent.closest("tr,[role=row]") ?? parent.closest("li,p,div,article,section,main,dt,dd,header,footer,h1,h2,h3") ?? parent;
      chars += value.length;
      if (chars > 250000) return { records, truncated: true };
      if (last === block) records[records.length - 1] += " " + value;
      else records.push(value);
      last = block;
    }
    return { records, truncated:false };
  });
  const body = scan.records.join("\n");
  const matches = identifier ? targetRows(body, identifier) : [];
  const excerpt = matches.length ? matches.join("\n") : body;
  const text = String(redactComputerValue(excerpt));
  return { text, truncated: scan.truncated || excerpt.length > 4000 || text !== excerpt };
}

// Only an explicitly enabled, visible, unambiguous text row may become an
// image input. No full-page screenshot, form, embedded frame or page storage.
export async function targetImage(page: Page, target:string, expected:string): Promise<Uint8Array | undefined> {
  if (!target || !expected || expected.includes("\n") || expected.length > 500 ||
    /password|sign in|verification code|one.time|token|secret|@|\d{12}/i.test(expected)) return;
  const locator = page.locator("tr,[role=row],p,li").filter({hasText:target, visible:true});
  if (await locator.count() !== 1) return;
  const url = page.url();
  const check = () => locator.evaluate((node, text) => {
    const rect = node.getBoundingClientRect();
    if (rect.width > 1024 || rect.height > 160 || rect.width < 1 || rect.height < 1 ||
      rect.top < 0 || rect.left < 0 || rect.right > innerWidth || rect.bottom > innerHeight ||
      node.closest("form,[contenteditable],[hidden],[aria-hidden=true]") ||
      (node as HTMLElement).innerText.trim().replace(/\s+/g," ") !== text) return false;
    for (const child of [node, ...Array.from(node.querySelectorAll("*"))]) {
      if (!child.matches("tr,td,th,p,li,span,strong,em,b,i,div") ||
          getComputedStyle(child).backgroundImage !== "none" || !child.checkVisibility({checkOpacity:true, checkVisibilityCSS:true})) return false;
    }
    for (const other of Array.from(document.querySelectorAll("input,textarea,select,iframe,video,canvas,[contenteditable]"))) {
      const r = other.getBoundingClientRect();
      if (r.left < rect.right && r.right > rect.left && r.top < rect.bottom && r.bottom > rect.top) return false;
    }
    return true;
  }, expected);
  if (!await check()) return;
  const png = await locator.screenshot({type:"png", scale:"css", timeout:1500, animations:"disabled"});
  if (png.length <= 196608 && page.url() === url && await check()) return png;
}
